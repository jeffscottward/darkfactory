// What: Workflow evidence and message persistence and cursor-paginated owner queries.
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts.
import { createHash } from "node:crypto";
import {
  workflowJournal,
  workflowRuns,
  workflowSnapshots,
} from "../../schema/workflow.ts";
import { byteLength, validateEvent } from "./codec.ts";
import { projectionOrConflict, readProjection } from "./projection.ts";
import {
  WorkflowConcurrencyError,
  WorkflowProjectionIntegrityError,
  type WorkflowRecordPageOptions,
} from "./types.ts";
import { type DatabaseExecutor, withTransaction } from "@darkfactory/db/server";
import { and as andWhere, desc, eq, lt, or as orWhere } from "drizzle-orm";
import { workflowEvidence, workflowMessages } from "../../schema/workflow.ts";
import { required } from "../shared/required.ts";
import {
  canonicalWorkflowJson,
  hashWorkflowEvidenceRequest,
  redactBoundedObject,
  redactText,
} from "./codec.ts";
import {
  boundedInteger,
  decodeWorkflowRecordCursor,
  recordPage,
  requireHash,
  requireNonBlank,
} from "./cursors.ts";
import { appendLocked, lockRun } from "./projection.ts";
import {
  type AddWorkflowEvidenceInput,
  type AddWorkflowMessageAndAppendInput,
  IDEMPOTENCY_KEY_PATTERN,
  MAX_EVIDENCE_BYTES,
  MAX_IDEMPOTENCY_KEY_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_SUMMARY_BYTES,
  MAX_WORKFLOW_MESSAGES_PER_RUN,
  type ResolvedOptions,
  WorkflowMessageCapacityError,
  WorkflowPersistenceInputError,
  type WorkflowRepository,
  WorkflowRunTerminalError,
} from "./types.ts";

export const createWorkflowRecordOperations = (
  database: DatabaseExecutor,
  options: ResolvedOptions
): Pick<
  WorkflowRepository,
  | "listEvidenceByOwner"
  | "findEvidenceByOwner"
  | "listMessagesByOwner"
  | "addEvidence"
  | "addMessageAndAppend"
> => ({
  listEvidenceByOwner: async (
    runId: string,
    ownerId: string,
    listOptions: WorkflowRecordPageOptions = {}
  ) => {
    requireNonBlank(runId, "runId");
    requireNonBlank(ownerId, "ownerId");
    const limit = boundedInteger(listOptions.limit ?? 100, 1, 100, "limit");
    const cursor =
      listOptions.cursor === undefined
        ? undefined
        : decodeWorkflowRecordCursor(listOptions.cursor);
    if (
      cursor !== undefined &&
      (cursor.kind !== "evidence" || cursor.runId !== runId)
    ) {
      throw new WorkflowPersistenceInputError(
        "workflow record cursor does not match the requested evidence"
      );
    }
    const cursorCondition =
      cursor === undefined
        ? undefined
        : orWhere(
            lt(workflowEvidence.createdAt, cursor.createdAt),
            andWhere(
              eq(workflowEvidence.createdAt, cursor.createdAt),
              lt(workflowEvidence.id, cursor.id)
            )
          );
    const rows = await database
      .select({ evidence: workflowEvidence })
      .from(workflowEvidence)
      .innerJoin(
        workflowRuns,
        andWhere(
          eq(workflowRuns.id, workflowEvidence.runId),
          eq(workflowRuns.ownerId, ownerId)
        )
      )
      .where(
        cursorCondition === undefined
          ? eq(workflowEvidence.runId, runId)
          : andWhere(eq(workflowEvidence.runId, runId), cursorCondition)
      )
      .orderBy(desc(workflowEvidence.createdAt), desc(workflowEvidence.id))
      .limit(limit + 1);
    return recordPage(
      rows.map(({ evidence }) => evidence),
      limit,
      "evidence",
      runId
    );
  },
  findEvidenceByOwner: async (id: string, runId: string, ownerId: string) => {
    requireNonBlank(id, "evidence.id");
    requireNonBlank(runId, "runId");
    requireNonBlank(ownerId, "ownerId");
    const [row] = await database
      .select({ evidence: workflowEvidence })
      .from(workflowEvidence)
      .innerJoin(
        workflowRuns,
        andWhere(
          eq(workflowRuns.id, workflowEvidence.runId),
          eq(workflowRuns.ownerId, ownerId)
        )
      )
      .where(
        andWhere(eq(workflowEvidence.id, id), eq(workflowEvidence.runId, runId))
      )
      .limit(1);
    return row?.evidence ?? null;
  },
  listMessagesByOwner: async (
    runId: string,
    ownerId: string,
    listOptions: WorkflowRecordPageOptions = {}
  ) => {
    requireNonBlank(runId, "runId");
    requireNonBlank(ownerId, "ownerId");
    const limit = boundedInteger(listOptions.limit ?? 100, 1, 100, "limit");
    const cursor =
      listOptions.cursor === undefined
        ? undefined
        : decodeWorkflowRecordCursor(listOptions.cursor);
    if (
      cursor !== undefined &&
      (cursor.kind !== "message" || cursor.runId !== runId)
    ) {
      throw new WorkflowPersistenceInputError(
        "workflow record cursor does not match the requested messages"
      );
    }
    const cursorCondition =
      cursor === undefined
        ? undefined
        : orWhere(
            lt(workflowMessages.createdAt, cursor.createdAt),
            andWhere(
              eq(workflowMessages.createdAt, cursor.createdAt),
              lt(workflowMessages.id, cursor.id)
            )
          );
    const rows = await database
      .select({ message: workflowMessages })
      .from(workflowMessages)
      .innerJoin(
        workflowRuns,
        andWhere(
          eq(workflowRuns.id, workflowMessages.runId),
          eq(workflowRuns.ownerId, ownerId)
        )
      )
      .where(
        cursorCondition === undefined
          ? eq(workflowMessages.runId, runId)
          : andWhere(eq(workflowMessages.runId, runId), cursorCondition)
      )
      .orderBy(desc(workflowMessages.createdAt), desc(workflowMessages.id))
      .limit(limit + 1);
    return recordPage(
      rows.map(({ message }) => message),
      limit,
      "message",
      runId
    );
  },

  addEvidence: async (input: AddWorkflowEvidenceInput) => {
    requireNonBlank(input.kind, "kind");
    const evidenceIdentity = hashWorkflowEvidenceRequest(input);
    const summary = redactText(
      evidenceIdentity.normalizedRawSummary,
      MAX_SUMMARY_BYTES,
      "summary"
    );
    const data = redactBoundedObject(input.data, MAX_EVIDENCE_BYTES, "data");
    return await withTransaction(database, async (transaction) => {
      await lockRun(transaction, input.runId, input.ownerId);
      const [evidence] = await transaction
        .insert(workflowEvidence)
        .values({
          id: input.id ?? options.generateId(),
          runId: input.runId,
          kind: evidenceIdentity.kind,
          requestHash: evidenceIdentity.requestHash,
          summary,
          data,
          createdAt: options.now(),
        })
        .returning();
      return required(evidence, "workflow evidence row");
    });
  },

  addMessageAndAppend: async (input: AddWorkflowMessageAndAppendInput) => {
    requireNonBlank(input.id, "id");
    const normalizedRawBody = input.content.trim();
    const requestHash = createHash("sha256")
      .update(
        canonicalWorkflowJson({
          ownerId: input.ownerId,
          runId: input.runId,
          authorId: input.authorId,
          body: normalizedRawBody,
        })
      )
      .digest("hex");
    const content = redactText(normalizedRawBody, MAX_MESSAGE_BYTES, "content");
    requireNonBlank(input.idempotencyKey, "idempotencyKey");
    if (
      byteLength(input.idempotencyKey) > MAX_IDEMPOTENCY_KEY_BYTES ||
      !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)
    ) {
      throw new WorkflowPersistenceInputError("idempotencyKey is invalid");
    }
    const event = validateEvent(input.event);
    if (
      input.event.type !== "OPERATOR_MESSAGE_ADDED" ||
      input.event["messageId"] !== input.id
    ) {
      throw new WorkflowPersistenceInputError(
        "operator message event must identify the persisted message"
      );
    }
    if (input.append !== null) {
      if (
        input.append.runId !== input.runId ||
        input.append.ownerId !== input.ownerId ||
        canonicalWorkflowJson(input.append.event) !==
          canonicalWorkflowJson(event)
      ) {
        throw new WorkflowPersistenceInputError(
          "operator message append must identify the same event and owned run"
        );
      }
      requireHash(input.append.expectedHeadHash, "append.expectedHeadHash");
      boundedInteger(
        input.append.expectedSequence,
        1,
        Number.MAX_SAFE_INTEGER - 1,
        "append.expectedSequence"
      );
    }

    return await withTransaction(database, async (transaction) => {
      const run = await lockRun(transaction, input.runId, input.ownerId);
      const [existing] = await transaction
        .select()
        .from(workflowMessages)
        .where(
          andWhere(
            eq(workflowMessages.runId, input.runId),
            eq(workflowMessages.idempotencyKey, input.idempotencyKey)
          )
        )
        .limit(1);
      if (existing) {
        if (
          existing.id !== input.id ||
          existing.requestHash !== requestHash ||
          existing.authorId !== input.authorId ||
          existing.content !== content
        ) {
          throw new WorkflowConcurrencyError();
        }
        const [journalEntry] = await transaction
          .select()
          .from(workflowJournal)
          .where(eq(workflowJournal.eventId, input.event.eventId))
          .limit(1);
        if (
          !journalEntry ||
          journalEntry.runId !== input.runId ||
          journalEntry.eventType !== "OPERATOR_MESSAGE_ADDED" ||
          journalEntry.event["messageId"] !== existing.id
        ) {
          throw new WorkflowConcurrencyError();
        }
        return Object.freeze({
          duplicate: true,
          message: existing,
          projection: projectionOrConflict(
            await readProjection(transaction, input.runId, input.ownerId)
          ),
        });
      }

      if (run.state === "completed" || run.state === "cancelled") {
        throw new WorkflowRunTerminalError(run.state);
      }
      const [snapshot] = await transaction
        .select()
        .from(workflowSnapshots)
        .where(eq(workflowSnapshots.runId, input.runId))
        .limit(1);
      const messageCount = snapshot?.context["messageCount"];
      if (
        snapshot === undefined ||
        !Number.isSafeInteger(messageCount) ||
        (messageCount as number) < 0
      ) {
        throw new WorkflowProjectionIntegrityError(
          "snapshot message count is invalid"
        );
      }
      if ((messageCount as number) >= MAX_WORKFLOW_MESSAGES_PER_RUN) {
        throw new WorkflowMessageCapacityError();
      }
      if (input.append === null) throw new WorkflowConcurrencyError();
      const expectedContext = {
        ...snapshot.context,
        messageCount: (messageCount as number) + 1,
      };
      if (
        input.append.snapshot.state !== run.state ||
        canonicalWorkflowJson(input.append.snapshot.context) !==
          canonicalWorkflowJson(expectedContext) ||
        (input.append.snapshot.effectHash ?? null) !== snapshot.effectHash ||
        (input.append.snapshot.effectScope ?? null) !== snapshot.effectScope ||
        (input.append.effects?.length ?? 0) !== 0
      ) {
        throw new WorkflowConcurrencyError();
      }
      const appended = await appendLocked(
        transaction,
        run,
        input.append,
        event,
        options
      );
      if (appended.duplicate) throw new WorkflowConcurrencyError();
      const [message] = await transaction
        .insert(workflowMessages)
        .values({
          id: input.id,
          runId: input.runId,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          authorId: input.authorId,
          content,
          createdAt: options.now(),
        })
        .returning();
      if (!message) throw new WorkflowConcurrencyError();
      return Object.freeze({
        duplicate: false,
        message,
        projection: appended.projection,
      });
    });
  },
});
