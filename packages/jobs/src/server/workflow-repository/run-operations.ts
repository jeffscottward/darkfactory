// What: Workflow run creation, journal append, approval decisions and owner-scoped listing operations.
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts.
import { createHash } from "node:crypto";
import {
  WORKFLOW_EVENT_VERSION,
  WORKFLOW_MACHINE_ID,
  WORKFLOW_MACHINE_VERSION,
  WORKFLOW_STATES,
  type WorkflowState,
} from "../../schema/workflow.ts";
import { projectionOrConflict } from "./projection.ts";
import {
  MAX_ERROR_BYTES,
  type PersistedWorkflowEvent,
  type WorkflowAppendResult,
  WorkflowConcurrencyError,
  type WorkflowProjection,
  WorkflowProjectionIntegrityError,
} from "./types.ts";
import { type DatabaseExecutor, withTransaction } from "@darkfactory/db/server";
import { and as andWhere, desc, eq, lt, or as orWhere, sql } from "drizzle-orm";
import {
  GENESIS_WORKFLOW_JOURNAL_HASH,
  workflowApprovals,
  workflowJournal,
  workflowRuns,
  workflowSnapshots,
} from "../../schema/workflow.ts";
import { required } from "../shared/required.ts";
import {
  canonicalWorkflowJson,
  hashWorkflowJournalEntryV1,
  redactText,
  validateEvent,
  validateSnapshot,
} from "./codec.ts";
import {
  boundedInteger,
  databaseNonNegativeInteger,
  decodeWorkflowRunsCursor,
  requireHash,
  requireNonBlank,
} from "./cursors.ts";
import {
  appendLocked,
  insertEffects,
  lockRun,
  readProjection,
  readProjections,
} from "./projection.ts";
import {
  type AppendWorkflowInput,
  type CreateWorkflowApprovalInput,
  type CreateWorkflowRunInput,
  type DecideWorkflowApprovalAndAppendInput,
  MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL,
  MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER,
  MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER,
  type QueryRows,
  type ResolvedOptions,
  StaleWorkflowApprovalError,
  WORKFLOW_CAPACITY_GLOBAL_LOCK_CLASS,
  WORKFLOW_CAPACITY_OWNER_LOCK_CLASS,
  WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS,
  WorkflowPersistenceInputError,
  type WorkflowRepository,
  WorkflowRunCapacityError,
  WorkflowRunSubmissionRateError,
} from "./types.ts";

export const createWorkflowRunOperations = (
  database: DatabaseExecutor,
  options: ResolvedOptions
): Pick<
  WorkflowRepository,
  | "createRun"
  | "append"
  | "findProjectionByOwner"
  | "listProjectionsByOwner"
  | "decideApprovalAndAppend"
  | "listRunsByOwner"
  | "createApproval"
> => ({
  createRun: async (
    input: CreateWorkflowRunInput
  ): Promise<WorkflowProjection> => {
    requireNonBlank(input.ownerId, "ownerId");
    const event = validateEvent(input.event);
    const sequence = 1;
    const hash = hashWorkflowJournalEntryV1({
      sequence,
      previousHash: GENESIS_WORKFLOW_JOURNAL_HASH,
      event: event as PersistedWorkflowEvent,
    });
    const context = validateSnapshot(input.snapshot, sequence, hash);
    const runId = input.id ?? options.generateId();
    const occurredAt = new Date(input.event.occurredAt);
    const timestamp = options.now();

    return await withTransaction(database, async (transaction) => {
      const globalCapacityLock = WORKFLOW_CAPACITY_GLOBAL_LOCK_CLASS;
      const ownerCapacityLock = WORKFLOW_CAPACITY_OWNER_LOCK_CLASS;
      await transaction.execute(
        sql`select pg_advisory_xact_lock(${globalCapacityLock}, 0)`
      );
      await transaction.execute(
        sql`select pg_advisory_xact_lock(${ownerCapacityLock}, hashtext(${input.ownerId}))`
      );
      const replayResult = await transaction.execute(sql`
          select ${workflowRuns.ownerId} as owner_id
          from ${workflowRuns}
          where ${workflowRuns.id} = ${runId}
          limit 1
        `);
      const replayOwner = (
        replayResult as unknown as QueryRows<{ owner_id: string }>
      ).rows[0]?.owner_id;
      if (replayOwner === input.ownerId) {
        throw new WorkflowConcurrencyError();
      }

      const admissionResult = await transaction.execute(sql`
          select
            submissions.submission_count,
            submissions.retry_after_seconds,
            active.owner_count,
            active.global_count
          from (
            select
              count(*)::bigint as submission_count,
              greatest(
                1,
                ceil(extract(epoch from (
                  min(${workflowRuns.createdAt})
                    + make_interval(secs => ${WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS})
                    - now()
                )))
              )::bigint as retry_after_seconds
            from ${workflowRuns}
            where ${workflowRuns.ownerId} = ${input.ownerId}
              and ${workflowRuns.createdAt} >= now()
                - make_interval(secs => ${WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS})
          ) as submissions
          cross join (
            select
              count(*) filter (
                where ${workflowRuns.ownerId} = ${input.ownerId}
              )::bigint as owner_count,
              count(*)::bigint as global_count
            from ${workflowRuns}
            where ${workflowRuns.state} not in ('completed', 'cancelled')
          ) as active
        `);
      const admission = (
        admissionResult as unknown as QueryRows<{
          submission_count: unknown;
          retry_after_seconds: unknown;
          owner_count: unknown;
          global_count: unknown;
        }>
      ).rows[0];
      if (admission === undefined) {
        throw new WorkflowProjectionIntegrityError(
          "workflow run admission query returned no result"
        );
      }
      const submissionCount = databaseNonNegativeInteger(
        admission.submission_count,
        "workflow run admission query returned an invalid submission count"
      );
      if (submissionCount >= MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER) {
        const retryAfterSeconds = databaseNonNegativeInteger(
          admission.retry_after_seconds,
          "workflow run admission query returned invalid retry guidance"
        );
        if (retryAfterSeconds < 1) {
          throw new WorkflowProjectionIntegrityError(
            "workflow run admission query returned invalid retry guidance"
          );
        }
        throw new WorkflowRunSubmissionRateError(retryAfterSeconds);
      }

      if (
        input.snapshot.state !== "completed" &&
        input.snapshot.state !== "cancelled"
      ) {
        const ownerCount = databaseNonNegativeInteger(
          admission.owner_count,
          "workflow run capacity query returned invalid counts"
        );
        const globalCount = databaseNonNegativeInteger(
          admission.global_count,
          "workflow run capacity query returned invalid counts"
        );
        if (
          ownerCount >= MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER ||
          globalCount >= MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL
        ) {
          throw new WorkflowRunCapacityError();
        }
      }
      await transaction.insert(workflowRuns).values({
        id: runId,
        ownerId: input.ownerId,
        machineId: WORKFLOW_MACHINE_ID,
        machineVersion: WORKFLOW_MACHINE_VERSION,
        state: input.snapshot.state,
        headSequence: sequence,
        headHash: hash,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      await transaction.insert(workflowJournal).values({
        runId,
        sequence,
        eventId: input.event.eventId,
        eventType: input.event.type,
        eventVersion: WORKFLOW_EVENT_VERSION,
        event,
        occurredAt,
        previousHash: GENESIS_WORKFLOW_JOURNAL_HASH,
        hash,
      });
      await transaction.insert(workflowSnapshots).values({
        runId,
        sequence,
        machineId: WORKFLOW_MACHINE_ID,
        machineVersion: WORKFLOW_MACHINE_VERSION,
        state: input.snapshot.state,
        context,
        journalHeadHash: hash,
        effectHash: input.snapshot.effectHash ?? null,
        effectScope: input.snapshot.effectScope ?? null,
        updatedAt: timestamp,
      });
      await insertEffects(
        transaction,
        runId,
        input.effects ?? [],
        options,
        timestamp
      );
      return projectionOrConflict(
        await readProjection(transaction, runId, input.ownerId)
      );
    });
  },

  append: async (input: AppendWorkflowInput): Promise<WorkflowAppendResult> => {
    requireNonBlank(input.runId, "runId");
    requireNonBlank(input.ownerId, "ownerId");
    requireHash(input.expectedHeadHash, "expectedHeadHash");
    boundedInteger(
      input.expectedSequence,
      1,
      Number.MAX_SAFE_INTEGER - 1,
      "expectedSequence"
    );
    const event = validateEvent(input.event);

    return await withTransaction(database, async (transaction) => {
      const run = await lockRun(transaction, input.runId, input.ownerId);
      return appendLocked(transaction, run, input, event, options);
    });
  },
  findProjectionByOwner: async (runId: string, ownerId: string) => {
    requireNonBlank(runId, "runId");
    requireNonBlank(ownerId, "ownerId");
    return await database.transaction(
      (transaction) => readProjection(transaction, runId, ownerId),
      { isolationLevel: "repeatable read", accessMode: "read only" }
    );
  },
  listProjectionsByOwner: async (
    ownerId: string,
    runIds: readonly string[]
  ): Promise<readonly WorkflowProjection[]> => {
    requireNonBlank(ownerId, "ownerId");
    if (runIds.length === 0) return Object.freeze([]);
    boundedInteger(runIds.length, 1, 100, "runIds.length");
    for (const runId of runIds) requireNonBlank(runId, "runId");
    return await database.transaction(
      (transaction) => readProjections(transaction, ownerId, runIds),
      { isolationLevel: "repeatable read", accessMode: "read only" }
    );
  },
  decideApprovalAndAppend: async (
    input: DecideWorkflowApprovalAndAppendInput
  ): Promise<WorkflowAppendResult> => {
    const decision = input.approval;
    const append = input.append;
    requireNonBlank(decision.id, "approval.id");
    requireNonBlank(decision.runId, "approval.runId");
    requireNonBlank(decision.ownerId, "approval.ownerId");
    if (
      append.runId !== decision.runId ||
      append.ownerId !== decision.ownerId
    ) {
      throw new WorkflowPersistenceInputError(
        "approval and append must identify the same owned run"
      );
    }
    requireNonBlank(decision.decidedBy, "decidedBy");
    requireHash(append.expectedHeadHash, "expectedHeadHash");
    boundedInteger(
      append.expectedSequence,
      1,
      Number.MAX_SAFE_INTEGER - 1,
      "expectedSequence"
    );
    const normalizedRawReason =
      decision.reason === undefined || decision.reason === null
        ? null
        : decision.reason.trim();
    const reason =
      normalizedRawReason === null
        ? null
        : redactText(normalizedRawReason, MAX_ERROR_BYTES, "reason");
    const event = validateEvent(append.event);
    const decisionRequestHash = createHash("sha256")
      .update(
        canonicalWorkflowJson({
          approvalId: decision.id,
          runId: decision.runId,
          ownerId: decision.ownerId,
          decidedBy: decision.decidedBy,
          decision: decision.decision,
          reason: normalizedRawReason,
          event,
        })
      )
      .digest("hex");

    return await withTransaction(database, async (transaction) => {
      const run = await lockRun(transaction, decision.runId, decision.ownerId);
      const [approval] = await transaction
        .select()
        .from(workflowApprovals)
        .where(
          andWhere(
            eq(workflowApprovals.id, decision.id),
            eq(workflowApprovals.runId, decision.runId)
          )
        )
        .limit(1);
      const [existing] = await transaction
        .select()
        .from(workflowJournal)
        .where(eq(workflowJournal.eventId, append.event.eventId))
        .limit(1);
      if (
        approval?.status === decision.decision &&
        approval.decidedBy === decision.decidedBy &&
        approval.decisionRequestHash === decisionRequestHash &&
        existing?.runId === append.runId &&
        canonicalWorkflowJson(existing.event) === canonicalWorkflowJson(event)
      ) {
        return Object.freeze({
          duplicate: true,
          projection: projectionOrConflict(
            await readProjection(transaction, append.runId, append.ownerId)
          ),
        });
      }
      const [snapshot] = await transaction
        .select()
        .from(workflowSnapshots)
        .where(eq(workflowSnapshots.runId, decision.runId))
        .limit(1);
      if (
        approval?.status !== "pending" ||
        !snapshot ||
        approval.snapshotSequence !== run.headSequence ||
        approval.journalHeadHash !== run.headHash ||
        snapshot.sequence !== approval.snapshotSequence ||
        snapshot.journalHeadHash !== approval.journalHeadHash ||
        snapshot.effectHash !== approval.effectHash ||
        snapshot.effectScope !== approval.effectScope
      ) {
        throw new StaleWorkflowApprovalError();
      }
      const [decided] = await transaction
        .update(workflowApprovals)
        .set({
          status: decision.decision,
          decidedBy: decision.decidedBy,
          decisionReason: reason,
          decisionRequestHash,
          decidedAt: options.now(),
        })
        .where(
          andWhere(
            eq(workflowApprovals.id, decision.id),
            eq(workflowApprovals.status, "pending")
          )
        )
        .returning();
      if (!decided) throw new StaleWorkflowApprovalError();
      return appendLocked(transaction, run, append, event, options);
    });
  },
  listRunsByOwner: async (
    ownerId: string,
    listOptions: Readonly<{
      limit?: number;
      cursor?: string;
      state?: WorkflowState;
    }> = {}
  ) => {
    requireNonBlank(ownerId, "ownerId");
    const limit = boundedInteger(listOptions.limit ?? 50, 1, 101, "limit");
    if (
      listOptions.state !== undefined &&
      !(WORKFLOW_STATES as readonly string[]).includes(listOptions.state)
    ) {
      throw new WorkflowPersistenceInputError("state is invalid");
    }
    const ownerAndState =
      listOptions.state === undefined
        ? eq(workflowRuns.ownerId, ownerId)
        : andWhere(
            eq(workflowRuns.ownerId, ownerId),
            eq(workflowRuns.state, listOptions.state)
          );
    const cursor =
      listOptions.cursor === undefined
        ? undefined
        : decodeWorkflowRunsCursor(listOptions.cursor);
    if (cursor !== undefined && cursor.state !== listOptions.state) {
      throw new WorkflowPersistenceInputError(
        "workflow run cursor does not match the requested state"
      );
    }
    if (cursor !== undefined) {
      const [knownCursor] = await database
        .select({ id: workflowRuns.id })
        .from(workflowRuns)
        .where(
          andWhere(
            eq(workflowRuns.ownerId, ownerId),
            eq(workflowRuns.id, cursor.id)
          )
        )
        .limit(1);
      if (knownCursor === undefined) {
        throw new WorkflowPersistenceInputError(
          "workflow run cursor is invalid"
        );
      }
    }
    const cursorCondition =
      cursor === undefined
        ? undefined
        : orWhere(
            lt(workflowRuns.updatedAt, cursor.updatedAt),
            andWhere(
              eq(workflowRuns.updatedAt, cursor.updatedAt),
              lt(workflowRuns.id, cursor.id)
            )
          );
    return database
      .select()
      .from(workflowRuns)
      .where(
        cursorCondition === undefined
          ? ownerAndState
          : andWhere(ownerAndState, cursorCondition)
      )
      .orderBy(desc(workflowRuns.updatedAt), desc(workflowRuns.id))
      .limit(limit);
  },

  createApproval: async (input: CreateWorkflowApprovalInput) => {
    requireNonBlank(input.effectScope, "effectScope");
    requireHash(input.journalHeadHash, "journalHeadHash");
    requireHash(input.effectHash, "effectHash");
    return await withTransaction(database, async (transaction) => {
      const run = await lockRun(transaction, input.runId, input.ownerId);
      const [snapshot] = await transaction
        .select()
        .from(workflowSnapshots)
        .where(eq(workflowSnapshots.runId, input.runId))
        .limit(1);
      if (
        !snapshot ||
        input.machineId !== WORKFLOW_MACHINE_ID ||
        input.machineVersion !== WORKFLOW_MACHINE_VERSION ||
        input.eventVersion !== WORKFLOW_EVENT_VERSION ||
        input.snapshotSequence !== run.headSequence ||
        input.journalHeadHash !== run.headHash ||
        snapshot.sequence !== input.snapshotSequence ||
        snapshot.journalHeadHash !== input.journalHeadHash ||
        snapshot.effectHash !== input.effectHash ||
        snapshot.effectScope !== input.effectScope
      ) {
        throw new StaleWorkflowApprovalError();
      }
      const [approval] = await transaction
        .insert(workflowApprovals)
        .values({
          id: input.id ?? options.generateId(),
          runId: input.runId,
          status: "pending",
          machineId: WORKFLOW_MACHINE_ID,
          machineVersion: WORKFLOW_MACHINE_VERSION,
          eventVersion: WORKFLOW_EVENT_VERSION,
          snapshotSequence: input.snapshotSequence,
          journalHeadHash: input.journalHeadHash,
          effectHash: input.effectHash,
          effectScope: input.effectScope,
          createdAt: options.now(),
        })
        .returning();
      return required(approval, "workflow approval row");
    });
  },
});
