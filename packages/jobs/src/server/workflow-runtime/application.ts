// What: Workflow application service orchestrating run lifecycle transitions and approval decisions.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts.
import {
  canonicalJsonV1,
  createWorkflowApprovalBindingV1,
  isWorkflowRelativePathV1,
} from "../../workflow/index.ts";
import {
  parseWorkflowPlanEvidenceV1,
  type WorkflowPlanEvidenceV1,
} from "../wayfinder/plan-evidence.ts";
import { required } from "../shared/required.ts";
import type {
  AddWorkflowMessageInput,
  DecideWorkflowApprovalInput,
} from "../workflow-repository/workflow-repository.ts";
import type { WorkflowEffectFailure } from "../workflow-worker/workflow-worker.ts";
import type { VerifiedWorkflowProjection } from "./types.ts";
import {
  createInitialWorkflowSnapshotV1,
  transitionWorkflowV1,
  type WorkflowEventV1,
} from "../../workflow/index.ts";
import { isWorkflowError } from "../shared/workflow-error.ts";
import {
  type PersistedWorkflowEvent,
  WorkflowConcurrencyError,
  type WorkflowRepository,
  WorkflowRunNotFoundError,
  WorkflowRunTerminalError,
} from "../workflow-repository/workflow-repository.ts";
import type { WorkflowEffectCompletion } from "../workflow-worker/workflow-worker.ts";
import {
  MAX_WORKFLOW_FINALIZATION_EVIDENCE_BYTES,
  type WorkflowApplication,
  type WorkflowApplicationOptions,
  type WorkflowCompletionMetadata,
  WorkflowProjectionVerificationError,
} from "./types.ts";
import {
  completionEventId,
  completionPlanEvidence,
  evidenceIdFor,
  failureEventId,
  persistedEffects,
  persistedSnapshot,
  validImplementationArtifact,
  validVerificationEvidence,
  verifyProjection,
  workflowApprovalIdFor,
} from "./verification.ts";

export const createWorkflowApplication = (
  repository: WorkflowRepository,
  applicationOptions: WorkflowApplicationOptions = {}
): WorkflowApplication => {
  const now = applicationOptions.now ?? (() => new Date());
  const generateId =
    applicationOptions.generateId ?? (() => crypto.randomUUID());
  const requirePlanEvidence = async (
    ownerId: string,
    runId: string,
    evidenceId: string,
    digest: string
  ): Promise<WorkflowPlanEvidenceV1> => {
    const evidence = await repository.findEvidenceByOwner(
      evidenceId,
      runId,
      ownerId
    );
    if (evidence === null) {
      throw new WorkflowProjectionVerificationError(
        "Digest-bound plan evidence is missing"
      );
    }
    if (evidence.kind !== "plan.succeeded") {
      throw new WorkflowProjectionVerificationError(
        "Digest-bound plan evidence has an invalid kind"
      );
    }
    try {
      return parseWorkflowPlanEvidenceV1(evidence.data["plan"], digest);
    } catch (error) {
      if (isWorkflowError(error, "PLAN_EVIDENCE")) {
        throw new WorkflowProjectionVerificationError(
          "Digest-bound plan evidence is invalid"
        );
      }
      throw error;
    }
  };

  const verifyDurablePlan = async (
    projection: VerifiedWorkflowProjection
  ): Promise<VerifiedWorkflowProjection> => {
    const evidenceId = projection.snapshot.context.planEvidenceId;
    const digest = projection.snapshot.context.planHash;
    if (evidenceId === null || digest === null) {
      if (evidenceId !== null || digest !== null) {
        throw new WorkflowProjectionVerificationError(
          "Plan evidence identity is incomplete"
        );
      }
      return projection;
    }
    await requirePlanEvidence(
      projection.persistence.run.ownerId,
      projection.persistence.run.id,
      evidenceId,
      digest
    );
    return projection;
  };

  const findProjection = async (
    ownerId: string,
    runId: string
  ): Promise<VerifiedWorkflowProjection | null> => {
    const found = await repository.findProjectionByOwner(runId, ownerId);
    return found === null ? null : verifyDurablePlan(verifyProjection(found));
  };

  const listProjections = async (
    ownerId: string,
    runIds: readonly string[]
  ): Promise<readonly VerifiedWorkflowProjection[]> => {
    const found = await repository.listProjectionsByOwner(ownerId, runIds);
    return Object.freeze(found.map(verifyProjection));
  };

  const transitionEvent = async (
    input: Readonly<{
      ownerId: string;
      runId: string;
      event: WorkflowEventV1;
    }>
  ): Promise<VerifiedWorkflowProjection> => {
    const current = await findProjection(input.ownerId, input.runId);
    if (current === null) throw new WorkflowRunNotFoundError();
    if (
      current.journal.some(
        (entry) => entry.event.eventId === input.event.eventId
      )
    ) {
      return current;
    }
    if (input.event.type === "PLAN_SUCCEEDED") {
      await requirePlanEvidence(
        input.ownerId,
        input.runId,
        input.event.planEvidenceId,
        input.event.planHash
      );
    }
    const transitioned = transitionWorkflowV1(
      current.snapshot,
      input.event,
      "live"
    );
    const appended = await repository.append({
      runId: input.runId,
      ownerId: input.ownerId,
      expectedSequence: current.snapshot.sequence,
      expectedHeadHash: current.snapshot.journalHeadHash,
      event: input.event as unknown as PersistedWorkflowEvent,
      snapshot: persistedSnapshot(transitioned.snapshot),
      effects: persistedEffects(input.ownerId, transitioned.effects),
    });
    return verifyDurablePlan(verifyProjection(appended.projection));
  };

  const addMessage = async (
    input: AddWorkflowMessageInput &
      Readonly<{
        id: string;
        event: Extract<WorkflowEventV1, { type: "OPERATOR_MESSAGE_ADDED" }>;
      }>
  ): Promise<VerifiedWorkflowProjection> => {
    const current = await findProjection(input.ownerId, input.runId);
    if (current === null) throw new WorkflowRunNotFoundError();
    const existing = current.journal.find(
      (entry) => entry.event.eventId === input.event.eventId
    );
    if (
      existing !== undefined &&
      (existing.event.type !== "OPERATOR_MESSAGE_ADDED" ||
        existing.event.messageId !== input.id)
    ) {
      throw new WorkflowConcurrencyError();
    }

    let append: Parameters<
      WorkflowRepository["addMessageAndAppend"]
    >[0]["append"] = null;
    if (existing === undefined) {
      if (
        current.snapshot.state === "completed" ||
        current.snapshot.state === "cancelled"
      ) {
        throw new WorkflowRunTerminalError(current.snapshot.state);
      }
      const transitioned = transitionWorkflowV1(
        current.snapshot,
        input.event,
        "live"
      );
      append = {
        runId: input.runId,
        ownerId: input.ownerId,
        expectedSequence: current.snapshot.sequence,
        expectedHeadHash: current.snapshot.journalHeadHash,
        event: input.event as unknown as PersistedWorkflowEvent,
        snapshot: persistedSnapshot(transitioned.snapshot),
        effects: persistedEffects(input.ownerId, transitioned.effects),
      };
    }
    const added = await repository.addMessageAndAppend({
      ...input,
      event: input.event as unknown as PersistedWorkflowEvent,
      append,
    });
    return verifyProjection(added.projection);
  };

  const decideApproval = async (
    input: Readonly<{
      ownerId: string;
      runId: string;
      approval: DecideWorkflowApprovalInput;
      event: WorkflowEventV1;
    }>
  ): Promise<VerifiedWorkflowProjection> => {
    const current = await findProjection(input.ownerId, input.runId);
    if (current === null) throw new WorkflowRunNotFoundError();
    const existing = current.journal.find(
      (entry) => entry.event.eventId === input.event.eventId
    );
    const effectiveEvent = existing?.event ?? input.event;
    const transitioned = existing
      ? { snapshot: current.snapshot, effects: Object.freeze([]) }
      : transitionWorkflowV1(current.snapshot, effectiveEvent, "live");
    const appended = await repository.decideApprovalAndAppend({
      approval: input.approval,
      append: {
        runId: input.runId,
        ownerId: input.ownerId,
        expectedSequence: current.snapshot.sequence,
        expectedHeadHash: current.snapshot.journalHeadHash,
        event: effectiveEvent as unknown as PersistedWorkflowEvent,
        snapshot: persistedSnapshot(transitioned.snapshot),
        effects: persistedEffects(input.ownerId, transitioned.effects),
      },
    });
    return verifyProjection(appended.projection);
  };

  const finalizeTransition = async (
    input: WorkflowCompletionMetadata &
      Readonly<{ result: WorkflowEffectCompletion | WorkflowEffectFailure }>,
    status: "succeeded" | "failed",
    proposedEvent: WorkflowEventV1
  ): Promise<VerifiedWorkflowProjection | null> => {
    const current = await findProjection(input.ownerId, input.runId);
    if (current === null) throw new WorkflowRunNotFoundError();
    if (
      status === "succeeded" &&
      input.effectKind === "verify" &&
      (!("eventType" in input.result) ||
        current.snapshot.context.changeHash === null ||
        !validVerificationEvidence(
          input.result as WorkflowEffectCompletion,
          current.snapshot.context.changeHash
        ))
    ) {
      throw new WorkflowProjectionVerificationError(
        "verification completion is not bound to implementation evidence"
      );
    }
    const existing = current.journal.find(
      (entry) => entry.event.eventId === proposedEvent.eventId
    );
    let event: WorkflowEventV1;
    if (existing !== undefined && proposedEvent.type === "PLAN_SUCCEEDED") {
      if (
        existing.event.type !== "PLAN_SUCCEEDED" ||
        existing.event.planEvidenceId !== proposedEvent.planEvidenceId ||
        existing.event.planHash !== proposedEvent.planHash ||
        canonicalJsonV1(existing.event.implementationScope) !==
          canonicalJsonV1(proposedEvent.implementationScope)
      ) {
        throw new WorkflowProjectionVerificationError(
          "replayed plan completion does not match durable evidence"
        );
      }
      event = existing.event;
    } else {
      event = existing?.event ?? proposedEvent;
    }
    const transitioned =
      existing === undefined
        ? transitionWorkflowV1(current.snapshot, event, "live")
        : { snapshot: current.snapshot, effects: Object.freeze([]) };
    const approval =
      input.effectKind === "plan" && status === "succeeded"
        ? (() => {
            const approvalId = workflowApprovalIdFor(transitioned.snapshot);
            const binding = createWorkflowApprovalBindingV1(
              approvalId,
              transitioned.snapshot
            );
            return {
              id: approvalId,
              runId: input.runId,
              ownerId: input.ownerId,
              machineId: binding.machineId,
              machineVersion: binding.machineVersion,
              eventVersion: binding.eventVersion,
              snapshotSequence: binding.snapshotSequence,
              journalHeadHash: binding.journalHeadHash,
              effectHash: binding.effectHash,
              effectScope: canonicalJsonV1(binding.effectScope),
            };
          })()
        : undefined;
    const evidenceData = {
      effectId: input.effectId,
      effectKind: input.effectKind,
      effectScope: canonicalJsonV1(input.effectScope),
      ...input.result,
    };
    if (
      Buffer.byteLength(canonicalJsonV1(evidenceData)) >
      MAX_WORKFLOW_FINALIZATION_EVIDENCE_BYTES
    ) {
      throw new WorkflowProjectionVerificationError(
        "effect completion evidence exceeds the durable envelope"
      );
    }

    const finalized = await repository.finalizeEffect({
      id: input.outboxId,
      leaseOwner: input.leaseOwner,
      fence: input.fence,
      ownerId: input.ownerId,
      terminal: status === "succeeded" ? "completed" : "dead",
      ...(status === "failed" && "failureCode" in input.result
        ? { error: input.result.failureCode }
        : {}),
      append: {
        runId: input.runId,
        ownerId: input.ownerId,
        expectedSequence: current.snapshot.sequence,
        expectedHeadHash: current.snapshot.journalHeadHash,
        event: event as unknown as PersistedWorkflowEvent,
        snapshot: persistedSnapshot(transitioned.snapshot),
        effects: persistedEffects(input.ownerId, transitioned.effects),
      },
      evidence: {
        id: evidenceIdFor(input.effectId, status),
        runId: input.runId,
        ownerId: input.ownerId,
        kind: `${input.effectKind}.${status}`,
        summary: `${input.effectKind} effect ${status}`,
        data: evidenceData as unknown as Parameters<
          WorkflowRepository["addEvidence"]
        >[0]["data"],
      },
      ...(approval === undefined ? {} : { approval }),
    });
    if (finalized.projection === null) return null;
    return verifyDurablePlan(verifyProjection(finalized.projection));
  };

  const completeEffect = async (
    input: WorkflowCompletionMetadata &
      Readonly<{ result: WorkflowEffectCompletion }>
  ): Promise<VerifiedWorkflowProjection | null> => {
    const eventId = completionEventId(input.effectId);
    const evidenceId = evidenceIdFor(input.effectId, "succeeded");
    if (
      input.result.status !== "succeeded" ||
      input.result.exitCode !== 0 ||
      (input.effectKind === "plan" &&
        input.result.eventType !== "PLAN_SUCCEEDED") ||
      (input.effectKind === "verify" &&
        input.result.eventType !== "VERIFICATION_SUCCEEDED")
    ) {
      throw new WorkflowProjectionVerificationError(
        "effect completion lacks trusted success evidence"
      );
    }

    const plan = completionPlanEvidence(input.effectKind, input.result);

    let implementationChangeHash: string | null = null;
    if (input.effectKind === "implement") {
      if (
        input.result.eventType !== "IMPLEMENTATION_SUCCEEDED" ||
        input.result.changeHash === null ||
        !/^[a-f0-9]{64}$/u.test(input.result.changeHash) ||
        input.result.changedPaths.length === 0 ||
        input.result.changedPaths.length > 512 ||
        Buffer.byteLength(JSON.stringify(input.result.changedPaths)) >
          8 * 1024 ||
        !input.result.changedPaths.every(isWorkflowRelativePathV1) ||
        !validImplementationArtifact(input.result)
      ) {
        throw new WorkflowProjectionVerificationError(
          "implementation completion lacks bounded change evidence"
        );
      }
      implementationChangeHash = input.result.changeHash;
    }
    const occurredAt = now().toISOString();
    const event: WorkflowEventV1 =
      input.effectKind === "plan"
        ? {
            type: "PLAN_SUCCEEDED",
            eventId,
            eventVersion: 1,
            machineVersion: 1,
            occurredAt,
            planEvidenceId: evidenceId,
            planHash: required(plan, "plan evidence").digest,
            implementationScope: input.effectScope,
          }
        : input.effectKind === "implement"
          ? {
              type: "IMPLEMENTATION_SUCCEEDED",
              eventId,
              eventVersion: 1,
              machineVersion: 1,
              occurredAt,
              implementationEvidenceId: evidenceId,
              changeHash: required(
                implementationChangeHash,
                "implementation change hash"
              ),
              verificationScope: input.effectScope,
            }
          : {
              type: "VERIFICATION_SUCCEEDED",
              eventId,
              eventVersion: 1,
              machineVersion: 1,
              occurredAt,
              verificationEvidenceId: evidenceId,
            };
    return await finalizeTransition(input, "succeeded", event);
  };

  const failEffect = async (
    input: WorkflowCompletionMetadata &
      Readonly<{ result: WorkflowEffectFailure }>
  ): Promise<VerifiedWorkflowProjection | null> => {
    if (
      input.result.changedPaths.length > 512 ||
      Buffer.byteLength(JSON.stringify(input.result.changedPaths)) > 8 * 1024 ||
      (input.result.changedPaths.length > 0 &&
        input.result.changeHash === null) ||
      (input.result.changeHash !== null &&
        !/^[a-f0-9]{64}$/u.test(input.result.changeHash))
    ) {
      throw new WorkflowProjectionVerificationError(
        "effect failure has invalid change evidence"
      );
    }
    return await finalizeTransition(input, "failed", {
      type: "EFFECT_FAILED",
      eventId: failureEventId(input.effectId),
      eventVersion: 1,
      machineVersion: 1,
      occurredAt: now().toISOString(),
      effectKind: input.effectKind,
      failure: {
        code: input.result.failureCode,
        retryable: input.result.retryable,
      },
    });
  };

  return Object.freeze({
    repository,
    findProjection,
    listProjections,
    transition: transitionEvent,
    addMessage,
    decideApproval,
    createRun: async (input) => {
      const runId = input.runId ?? generateId();
      const initial = createInitialWorkflowSnapshotV1({
        runId,
        ownerId: input.ownerId,
      });
      const transitioned = transitionWorkflowV1(initial, input.event, "live");
      const created = await repository.createRun({
        id: runId,
        ownerId: input.ownerId,
        event: input.event as unknown as PersistedWorkflowEvent,
        snapshot: persistedSnapshot(transitioned.snapshot),
        effects: persistedEffects(input.ownerId, transitioned.effects),
      });
      return verifyProjection(created);
    },
    completeEffect,
    failEffect,
  });
};
