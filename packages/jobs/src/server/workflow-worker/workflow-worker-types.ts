import type { WorkflowExecutionModeV1 } from "../../workflow/index.ts";
import type {
  OmpCliAdapter,
  OmpExecutionResult,
  OmpPersistenceDisposition,
  OmpImplementationArtifact,
  OmpVerificationAttempt,
} from "../omp/omp.ts";
import type { WorkflowPlanEvidenceV1 } from "../wayfinder/plan-evidence.ts";
import type { WayfinderExecutionPort } from "../wayfinder/wayfinder.ts";

export const WORKFLOW_EFFECT_HANDLER_V1 = "workflow.omp";
export const WORKFLOW_EFFECT_HANDLER_V2 = "workflow.omp.v2";
export type WorkflowEffectHandler =
  | typeof WORKFLOW_EFFECT_HANDLER_V1
  | typeof WORKFLOW_EFFECT_HANDLER_V2;
export const DEFAULT_WORKFLOW_LEASE_MS = 30_000;
export const DEFAULT_WORKFLOW_HEARTBEAT_MS = 10_000;
export const DEFAULT_WORKFLOW_POLL_MS = 1000;

export type WorkflowEffectKind = "plan" | "implement" | "verify";

export type ClaimedWorkflowEffect = Readonly<{
  id: string;
  runId: string;
  ownerId: string;
  handler: WorkflowEffectHandler;
  idempotencyKey: string;
  effectId: string;
  effectKind: WorkflowEffectKind;
  effectScope: string;
  taskMetadata?: Readonly<{
    taskId: string;
    workspaceId: string;
    taskRevision: number;
    taskHash: string;
    sourceSequence: number;
    executionMode?: WorkflowExecutionModeV1;
    humanRequest?: string;
    planClarification?: string;
  }>;
  implementationEvidence?: unknown;
  implementationChangeHash?: unknown;
  attemptCount: number;
  leaseOwner: string;
  fenceToken: number;
}>;

export type WorkflowEffectCompletion = Readonly<{
  status: "succeeded";
  eventType:
    | "PLAN_SUCCEEDED"
    | "IMPLEMENTATION_SUCCEEDED"
    | "VERIFICATION_SUCCEEDED";
  exitCode: 0;
  durationMs: number;
  outputBytes: number;
  outputTruncated: boolean;
  outputRedacted: boolean;
  changeHash: string | null;
  changedPaths: readonly string[];
  verification?: OmpVerificationAttempt | null;
  plan: WorkflowPlanEvidenceV1 | null;
  implementationArtifact?: OmpImplementationArtifact | null;
}>;

export type WorkflowEffectFailure = Readonly<{
  status: "failed";
  eventType: "EFFECT_FAILED";
  failureCode: Exclude<OmpExecutionResult["status"], "succeeded">;
  exitCode: number | null;
  durationMs: number;
  outputBytes: number;
  outputTruncated: boolean;
  outputRedacted: boolean;
  changeHash: string | null;
  changedPaths: readonly string[];
  verification?: OmpVerificationAttempt | null;
  implementationArtifact?: OmpImplementationArtifact | null;

  retryable: boolean;
}>;

export type WorkflowOutboxPort = Readonly<{
  claimDueEffects: (
    input: Readonly<{
      handler: WorkflowEffectHandler;
      leaseOwner: string;
      limit: number;
      leaseMilliseconds: number;
    }>
  ) => Promise<readonly ClaimedWorkflowEffect[]>;
  heartbeatEffect: (
    input: Readonly<{
      id: string;
      leaseOwner: string;
      fenceToken: number;
      leaseMilliseconds: number;
    }>
  ) => Promise<boolean>;
  completeEffect: (
    input: Readonly<{
      id: string;
      leaseOwner: string;
      fenceToken: number;
      result: WorkflowEffectCompletion;
    }>
  ) => Promise<boolean>;
  failEffect: (
    input: Readonly<{
      id: string;
      leaseOwner: string;
      fenceToken: number;
      result: WorkflowEffectFailure;
    }>
  ) => Promise<boolean | OmpPersistenceDisposition>;
}>;

export type WorkflowWorkerItemResult = Readonly<{
  id: string;
  status: "completed" | "failed" | "lease-lost";
}>;

export type WorkflowOutboxWorker = Readonly<{
  runOnce: () => Promise<readonly WorkflowWorkerItemResult[]>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  isRunning: () => boolean;
}>;

export type WorkflowOutboxWorkerOptions = Readonly<{
  repository: WorkflowOutboxPort;
  adapter: OmpCliAdapter;
  wayfinderAdapter?: WayfinderExecutionPort;
  leaseOwner: string;
  authorizeRepository: (ownerId: string, repositoryId: string) => boolean;
  leaseMilliseconds?: number;
  heartbeatMilliseconds?: number;
  pollMilliseconds?: number;
  batchSize?: number;
}>;

export class WorkflowWorkerConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowWorkerConfigurationError";
  }
}
