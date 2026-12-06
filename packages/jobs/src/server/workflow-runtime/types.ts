// What: Shared types, constants and verification error class for the workflow runtime.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts and workflow-runtime/*.ts.
import type {
  WorkflowEventV1,
  WorkflowJournalEntryV1,
} from "../../workflow/index.ts";
import type {
  WorkflowEffectCompletion,
  WorkflowEffectFailure,
} from "../workflow-worker/workflow-worker.ts";
import type {
  WorkflowEffectKindV1,
  WorkflowEffectScopeV1,
  WorkflowSnapshotV1,
} from "../../workflow/index.ts";
import type { OmpCliAdapter } from "../omp/omp.ts";
import type { WayfinderExecutionPort } from "../wayfinder/wayfinder.ts";
import type {
  AddWorkflowMessageInput,
  DecideWorkflowApprovalInput,
  WorkflowProjection,
  WorkflowRepository,
} from "../workflow-repository/workflow-repository.ts";
import type { WorkflowWorkerItemResult } from "../workflow-worker/workflow-worker.ts";

export const MAX_WORKFLOW_FINALIZATION_EVIDENCE_BYTES = 48 * 1024;
export const MAX_EFFECT_ATTEMPTS = 3;
export const BASE_RETRY_MILLISECONDS = 1000;

export class WorkflowProjectionVerificationError extends Error {
  readonly workflowErrorCode = "PROJECTION_VERIFICATION" as const;
  readonly reason: string;

  constructor(reason: string) {
    super(`Workflow projection verification failed: ${reason}`);
    this.name = "WorkflowProjectionVerificationError";
    this.reason = reason;
  }
}

export type VerifiedWorkflowProjection = Readonly<{
  persistence: WorkflowProjection;
  snapshot: WorkflowSnapshotV1;
  journal: readonly WorkflowJournalEntryV1[];
}>;

export type WorkflowCompletionMetadata = Readonly<{
  ownerId: string;
  runId: string;
  effectId: string;
  effectKind: WorkflowEffectKindV1;
  outboxId: string;
  leaseOwner: string;
  fence: number;
  effectScope: WorkflowEffectScopeV1;
}>;

export type WorkflowApplication = Readonly<{
  repository: WorkflowRepository;
  createRun: (
    input: Readonly<{
      ownerId: string;
      runId?: string;
      event: Extract<WorkflowEventV1, { type: "RUN_SUBMITTED" }>;
    }>
  ) => Promise<VerifiedWorkflowProjection>;
  transition: (
    input: Readonly<{
      ownerId: string;
      runId: string;
      event: WorkflowEventV1;
    }>
  ) => Promise<VerifiedWorkflowProjection>;
  addMessage: (
    input: AddWorkflowMessageInput &
      Readonly<{
        id: string;
        event: Extract<WorkflowEventV1, { type: "OPERATOR_MESSAGE_ADDED" }>;
      }>
  ) => Promise<VerifiedWorkflowProjection>;
  decideApproval: (
    input: Readonly<{
      ownerId: string;
      runId: string;
      approval: DecideWorkflowApprovalInput;
      event: WorkflowEventV1;
    }>
  ) => Promise<VerifiedWorkflowProjection>;
  findProjection: (
    ownerId: string,
    runId: string
  ) => Promise<VerifiedWorkflowProjection | null>;
  listProjections: (
    ownerId: string,
    runIds: readonly string[]
  ) => Promise<readonly VerifiedWorkflowProjection[]>;
  completeEffect: (
    input: WorkflowCompletionMetadata &
      Readonly<{ result: WorkflowEffectCompletion }>
  ) => Promise<VerifiedWorkflowProjection | null>;
  failEffect: (
    input: WorkflowCompletionMetadata &
      Readonly<{ result: WorkflowEffectFailure }>
  ) => Promise<VerifiedWorkflowProjection | null>;
}>;

export type WorkflowApplicationOptions = Readonly<{
  now?: () => Date;
  generateId?: () => string;
}>;

export type WorkflowRepositoryOutboxAdapterOptions = Readonly<{
  repository: WorkflowRepository;
  application: WorkflowApplication;
  now?: () => Date;
}>;

export type WorkflowRetainedResourcePort = Pick<
  WorkflowRepository,
  | "claimRetainedResources"
  | "heartbeatRetainedResource"
  | "releaseRetainedResource"
  | "completeRetainedResource"
  | "failRetainedResource"
>;

export type WorkflowTerminalReconcilerResult = Readonly<{
  runId: string;
  status: "completed";
}>;

export type WorkflowTerminalReconciler = Readonly<{
  runOnce: () => Promise<readonly WorkflowTerminalReconcilerResult[]>;
  stop: () => Promise<void>;
}>;

export type WorkflowRuntimeOptions = WorkflowApplicationOptions &
  Readonly<{
    repository: WorkflowRepository;
    adapter: OmpCliAdapter;
    wayfinderAdapter?: WayfinderExecutionPort;
    leaseOwner: string;
    authorizeRepository: (ownerId: string, repositoryId: string) => boolean;
    leaseMilliseconds?: number;
    heartbeatMilliseconds?: number;
    batchSize?: number;
    cleanupLeaseMilliseconds?: number;
    cleanupHeartbeatMilliseconds?: number;
    cleanupBatchSize?: number;
  }>;

export type WorkflowRuntime = Readonly<{
  application: WorkflowApplication;
  runOnce: () => Promise<readonly WorkflowWorkerItemResult[]>;
  stop: () => Promise<void>;
}>;
