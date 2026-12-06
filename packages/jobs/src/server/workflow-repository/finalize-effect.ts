// What: Transactional workflow effect finalization (evidence, approval, retained resource registration and append).
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts.
import { createHash } from "node:crypto";
import {
  WORKFLOW_EVENT_VERSION,
  WORKFLOW_MACHINE_ID,
  WORKFLOW_MACHINE_VERSION,
} from "../../schema/workflow.ts";
import { hashWorkflowAppendRequest, validateEvent } from "./codec.ts";
import { boundedInteger } from "./cursors.ts";
import {
  readProjection,
  requestRetainedResourceCleanup,
} from "./projection.ts";
import {
  MAX_ERROR_BYTES,
  StaleWorkflowApprovalError,
  WorkflowConcurrencyError,
} from "./types.ts";
import { outboxEvents } from "@darkfactory/db/schema";
import { type DatabaseExecutor, withTransaction } from "@darkfactory/db/server";
import { and as andWhere, eq, sql } from "drizzle-orm";
import {
  workflowApprovals,
  workflowEvidence,
  workflowOmpResources,
} from "../../schema/workflow.ts";
import {
  canonicalWorkflowJson,
  hashWorkflowEvidenceRequest,
  redactText,
  requireSafeBoundedObject,
} from "./codec.ts";
import { requireHash, requireNonBlank } from "./cursors.ts";
import { appendLocked, lockRun } from "./projection.ts";
import {
  type FinalizeWorkflowEffectInput,
  MAX_EVIDENCE_BYTES,
  MAX_SUMMARY_BYTES,
  type QueryRows,
  type ResolvedOptions,
  type WorkflowEffectFinalizationResult,
  WorkflowPersistenceInputError,
  type WorkflowRepository,
} from "./types.ts";

export const createFinalizeEffectOperation = (
  database: DatabaseExecutor,
  options: ResolvedOptions
): Pick<WorkflowRepository, "finalizeEffect"> => ({
  finalizeEffect: async (
    input: FinalizeWorkflowEffectInput
  ): Promise<WorkflowEffectFinalizationResult> => {
    requireNonBlank(input.id, "effect.id");
    requireNonBlank(input.leaseOwner, "effect.leaseOwner");
    requireNonBlank(input.ownerId, "ownerId");
    requireNonBlank(input.append.runId, "append.runId");
    requireHash(input.append.expectedHeadHash, "append.expectedHeadHash");
    boundedInteger(input.fence, 1, Number.MAX_SAFE_INTEGER, "effect.fence");
    boundedInteger(
      input.append.expectedSequence,
      1,
      Number.MAX_SAFE_INTEGER - 1,
      "append.expectedSequence"
    );
    requireNonBlank(input.evidence.id, "evidence.id");
    if (
      input.append.runId !== input.evidence.runId ||
      input.append.ownerId !== input.ownerId ||
      input.evidence.ownerId !== input.ownerId
    ) {
      throw new WorkflowPersistenceInputError(
        "effect finalization must identify one owned run"
      );
    }
    requireNonBlank(input.evidence.kind, "evidence.kind");
    const evidenceIdentity = hashWorkflowEvidenceRequest(input.evidence);
    const summary = redactText(
      evidenceIdentity.normalizedRawSummary,
      MAX_SUMMARY_BYTES,
      "evidence.summary"
    );
    const data = requireSafeBoundedObject(
      input.evidence.data,
      MAX_EVIDENCE_BYTES,
      "evidence.data"
    );
    const event = validateEvent(input.append.event);
    const appendRequestHash = hashWorkflowAppendRequest(input.append, event);
    const normalizedRawError =
      input.terminal === "dead" ? (input.error ?? "").trim() : null;
    const terminalError =
      normalizedRawError === null
        ? null
        : redactText(normalizedRawError, MAX_ERROR_BYTES, "error");
    const finalizationRequestHash = createHash("sha256")
      .update(
        canonicalWorkflowJson({
          effectId: input.id,
          leaseOwner: input.leaseOwner,
          fence: input.fence,
          ownerId: input.ownerId,
          terminal: input.terminal,
          error: normalizedRawError,
          appendRequestHash,
          evidenceRequestHash: evidenceIdentity.requestHash,
          approval: input.approval ?? null,
        })
      )
      .digest("hex");

    return await withTransaction(database, async (transaction) => {
      const run = await lockRun(transaction, input.append.runId, input.ownerId);
      const finalized = await transaction.execute(
        input.terminal === "completed"
          ? sql`
              update outbox_events
              set published_at = clock_timestamp(),
                  lease_owner = null,
                  lease_expires_at = null,
                  last_error = null
              where id = ${input.id}
                and aggregate_type = 'workflow_run'
                and aggregate_id = ${input.append.runId}
                and lease_owner = ${input.leaseOwner}
                and fence = ${input.fence}
                and lease_expires_at > clock_timestamp()
                and published_at is null
                and dead_at is null
              returning id
            `
          : sql`
              update outbox_events
              set attempt_count = attempt_count + 1,
                  last_error = ${terminalError},
                  dead_at = clock_timestamp(),
                  lease_owner = null,
                  lease_expires_at = null
              where id = ${input.id}
                and aggregate_type = 'workflow_run'
                and aggregate_id = ${input.append.runId}
                and lease_owner = ${input.leaseOwner}
                and fence = ${input.fence}
                and lease_expires_at > clock_timestamp()
                and published_at is null
                and dead_at is null
              returning id
            `
      );
      if (
        (finalized as unknown as QueryRows<{ id: string }>).rows.length !== 1
      ) {
        const [terminal] = await transaction
          .select({ id: outboxEvents.id })
          .from(outboxEvents)
          .where(
            andWhere(
              eq(outboxEvents.id, input.id),
              eq(outboxEvents.aggregateType, "workflow_run"),
              eq(outboxEvents.aggregateId, input.append.runId),
              input.terminal === "completed"
                ? sql`${outboxEvents.publishedAt} is not null`
                : sql`${outboxEvents.deadAt} is not null`
            )
          )
          .limit(1);
        if (!terminal) {
          return Object.freeze({ status: "stale", projection: null });
        }
        const projection = await readProjection(
          transaction,
          input.append.runId,
          input.ownerId
        );
        if (projection === null) {
          return Object.freeze({ status: "stale", projection: null });
        }
        const existingEvent = projection.journal.find(
          (entry) => entry.eventId === input.append.event.eventId
        );
        if (
          existingEvent === undefined ||
          existingEvent.requestHash !== appendRequestHash
        ) {
          throw new WorkflowConcurrencyError();
        }
        const [existingEvidence] = await transaction
          .select()
          .from(workflowEvidence)
          .where(
            andWhere(
              eq(workflowEvidence.id, input.evidence.id),
              eq(workflowEvidence.runId, input.evidence.runId)
            )
          )
          .limit(1);
        if (
          !existingEvidence ||
          existingEvidence.requestHash !== finalizationRequestHash
        ) {
          throw new WorkflowConcurrencyError();
        }
        if (input.approval !== undefined) {
          const approval = input.approval;
          const [existingApproval] = await transaction
            .select()
            .from(workflowApprovals)
            .where(
              andWhere(
                eq(workflowApprovals.id, approval.id),
                eq(workflowApprovals.runId, approval.runId)
              )
            )
            .limit(1);
          if (
            !existingApproval ||
            existingApproval.machineId !== approval.machineId ||
            existingApproval.machineVersion !== approval.machineVersion ||
            existingApproval.eventVersion !== approval.eventVersion ||
            existingApproval.snapshotSequence !== approval.snapshotSequence ||
            existingApproval.journalHeadHash !== approval.journalHeadHash ||
            existingApproval.effectHash !== approval.effectHash ||
            existingApproval.effectScope !== approval.effectScope
          ) {
            throw new WorkflowConcurrencyError();
          }
        }
        return Object.freeze({
          status: "already-applied",
          projection,
        });
      }
      const appended = await appendLocked(
        transaction,
        run,
        input.append,
        event,
        options
      );
      const [savedEvidence] = await transaction
        .insert(workflowEvidence)
        .values({
          id: input.evidence.id,
          runId: input.evidence.runId,
          kind: evidenceIdentity.kind,
          requestHash: finalizationRequestHash,
          summary,
          data,
          createdAt: options.now(),
        })
        .onConflictDoNothing()
        .returning({ id: workflowEvidence.id });
      if (!savedEvidence) {
        const [existingEvidence] = await transaction
          .select()
          .from(workflowEvidence)
          .where(
            andWhere(
              eq(workflowEvidence.id, input.evidence.id),
              eq(workflowEvidence.runId, input.evidence.runId)
            )
          )
          .limit(1);
        if (
          !existingEvidence ||
          existingEvidence.requestHash !== finalizationRequestHash
        ) {
          throw new WorkflowConcurrencyError();
        }
      }
      if (evidenceIdentity.kind === "implement.succeeded") {
        const timestamp = options.now();
        const [savedResource] = await transaction
          .insert(workflowOmpResources)
          .values({
            runId: input.append.runId,
            ownerId: input.ownerId,
            evidenceId: input.evidence.id,
            fence: 0,
            createdAt: timestamp,
            updatedAt: timestamp,
          })
          .onConflictDoNothing()
          .returning({ runId: workflowOmpResources.runId });
        if (!savedResource) {
          const [existingResource] = await transaction
            .select()
            .from(workflowOmpResources)
            .where(eq(workflowOmpResources.runId, input.append.runId))
            .limit(1);
          if (
            !existingResource ||
            existingResource.ownerId !== input.ownerId ||
            existingResource.evidenceId !== input.evidence.id
          ) {
            throw new WorkflowConcurrencyError();
          }
        }
      }
      if (input.terminal === "dead") {
        await requestRetainedResourceCleanup(
          transaction,
          input.append.runId,
          options.now()
        );
      }
      if (input.approval !== undefined) {
        const approval = input.approval;
        const snapshot = appended.projection.snapshot;
        if (
          approval.runId !== input.append.runId ||
          approval.ownerId !== input.ownerId ||
          approval.machineId !== WORKFLOW_MACHINE_ID ||
          approval.machineVersion !== WORKFLOW_MACHINE_VERSION ||
          approval.eventVersion !== WORKFLOW_EVENT_VERSION ||
          approval.snapshotSequence !== snapshot.sequence ||
          approval.journalHeadHash !== snapshot.journalHeadHash ||
          approval.effectHash !== snapshot.effectHash ||
          approval.effectScope !== snapshot.effectScope
        ) {
          throw new StaleWorkflowApprovalError();
        }
        const [savedApproval] = await transaction
          .insert(workflowApprovals)
          .values({
            id: approval.id,
            runId: approval.runId,
            status: "pending",
            machineId: approval.machineId,
            machineVersion: approval.machineVersion,
            eventVersion: approval.eventVersion,
            snapshotSequence: approval.snapshotSequence,
            journalHeadHash: approval.journalHeadHash,
            effectHash: approval.effectHash,
            effectScope: approval.effectScope,
            createdAt: options.now(),
          })
          .onConflictDoNothing()
          .returning({ id: workflowApprovals.id });
        if (!savedApproval) {
          const [existingApproval] = await transaction
            .select()
            .from(workflowApprovals)
            .where(
              andWhere(
                eq(workflowApprovals.id, approval.id),
                eq(workflowApprovals.runId, approval.runId)
              )
            )
            .limit(1);
          if (
            !existingApproval ||
            existingApproval.machineId !== approval.machineId ||
            existingApproval.machineVersion !== approval.machineVersion ||
            existingApproval.eventVersion !== approval.eventVersion ||
            existingApproval.snapshotSequence !== approval.snapshotSequence ||
            existingApproval.journalHeadHash !== approval.journalHeadHash ||
            existingApproval.effectHash !== approval.effectHash ||
            existingApproval.effectScope !== approval.effectScope
          ) {
            throw new WorkflowConcurrencyError();
          }
        }
      }
      return Object.freeze({
        status: appended.duplicate ? "already-applied" : "applied",
        projection: appended.projection,
      });
    });
  },
});
