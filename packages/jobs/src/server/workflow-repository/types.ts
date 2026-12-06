// What: Constants, domain error classes and types for the durable workflow repository.
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts and workflow-repository/*.ts.
import type {
  WORKFLOW_EVENT_VERSION,
  WORKFLOW_MACHINE_ID,
  WORKFLOW_MACHINE_VERSION,
} from "../../schema/workflow.ts";
import type { JsonValue, OutboxEvent } from "@darkfactory/db/schema";
import type {
  WorkflowApproval,
  WorkflowEvidence,
  WorkflowJournalEntry,
  WorkflowMessage,
  WorkflowPersistedEvent,
  WorkflowRun,
  WorkflowSnapshot,
  WorkflowSnapshotContext,
  WorkflowState,
} from "../../schema/workflow.ts";

export const HASH_PATTERN = /^[0-9a-f]{64}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const MAX_REDACTION_DEPTH = 32;
export const MAX_EVENT_BYTES = 48 * 1024;
export const MAX_SNAPSHOT_BYTES = 48 * 1024;
export const MAX_EFFECT_BYTES = 48 * 1024;
export const MAX_EVIDENCE_BYTES = 48 * 1024;
export const MAX_SUMMARY_BYTES = 4 * 1024;
export const MAX_MESSAGE_BYTES = 8 * 1024;
export const MAX_IDEMPOTENCY_KEY_BYTES = 128;
export const MAX_ERROR_BYTES = 4 * 1024;
export const DEFAULT_LEASE_MILLISECONDS = 30_000;
export const DEFAULT_CLAIM_LIMIT = 10;
export const MAX_CLAIM_LIMIT = 100;
export const MAX_LEASE_MILLISECONDS = 5 * 60_000;
export const WORKFLOW_CAPACITY_GLOBAL_LOCK_CLASS = 1_464_210_001;
export const WORKFLOW_CAPACITY_OWNER_LOCK_CLASS = 1_464_210_002;

export const MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER = 20;
export const MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL = 200;

export const WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS = 60 * 60;
export const MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER = 20;

export const MAX_WORKFLOW_MESSAGES_PER_RUN = 100;

export class WorkflowPersistenceInputError extends Error {
  readonly workflowErrorCode = "PERSISTENCE_INPUT" as const;
  constructor(message: string) {
    super(`Invalid workflow persistence input: ${message}`);
    this.name = "WorkflowPersistenceInputError";
  }
}

export class WorkflowRunNotFoundError extends Error {
  readonly workflowErrorCode = "RUN_NOT_FOUND" as const;
  constructor() {
    super("Workflow run was not found for this owner");
    this.name = "WorkflowRunNotFoundError";
  }
}

export class WorkflowRunCapacityError extends Error {
  readonly workflowErrorCode = "RUN_CAPACITY" as const;
  constructor() {
    super("Workflow run admission is temporarily unavailable");
    this.name = "WorkflowRunCapacityError";
  }
}

export class WorkflowRunSubmissionRateError extends Error {
  readonly workflowErrorCode = "RUN_SUBMISSION_RATE" as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("Workflow run submission is temporarily limited; retry later");
    this.name = "WorkflowRunSubmissionRateError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class WorkflowConcurrencyError extends Error {
  readonly workflowErrorCode = "CONCURRENCY" as const;
  constructor() {
    super("Workflow run changed before the event could be appended");
    this.name = "WorkflowConcurrencyError";
  }
}

export class WorkflowRunTerminalError extends Error {
  readonly workflowErrorCode = "RUN_TERMINAL" as const;
  readonly state: "completed" | "cancelled";

  constructor(state: "completed" | "cancelled") {
    super(`Workflow run is ${state} and cannot accept operator messages`);
    this.name = "WorkflowRunTerminalError";
    this.state = state;
  }
}

export class WorkflowMessageCapacityError extends Error {
  readonly workflowErrorCode = "MESSAGE_CAPACITY" as const;
  constructor() {
    super("Workflow run has reached the operator message limit");
    this.name = "WorkflowMessageCapacityError";
  }
}

export class WorkflowProjectionIntegrityError extends Error {
  readonly workflowErrorCode = "PROJECTION_INTEGRITY" as const;
  constructor(message: string) {
    super(`Workflow projection integrity check failed: ${message}`);
    this.name = "WorkflowProjectionIntegrityError";
  }
}

export class StaleWorkflowApprovalError extends Error {
  readonly workflowErrorCode = "STALE_APPROVAL" as const;
  constructor() {
    super("Workflow approval no longer matches the current projection");
    this.name = "StaleWorkflowApprovalError";
  }
}

export type WorkflowRepositoryOptions = Readonly<{
  now?: () => Date;
  generateId?: () => string;
}>;

export type WorkflowRunsCursorKey = Readonly<{
  id: string;
  updatedAt: Date;
  state?: WorkflowState;
}>;

export type WorkflowRecordPageOptions = Readonly<{
  limit?: number;
  cursor?: string;
}>;

export type WorkflowRecordPage<Item> = Readonly<{
  items: readonly Item[];
  nextCursor: string | null;
}>;

export type ResolvedOptions = Readonly<{
  now: () => Date;
  generateId: () => string;
}>;

export type JsonObject = Readonly<Record<string, JsonValue>>;
export type QueryRows<Row> = Readonly<{ rows: Row[] }>;

export type PersistedWorkflowEvent = WorkflowPersistedEvent &
  Readonly<{
    type: string;
    eventId: string;
    eventVersion: 1;
    machineVersion: 1;
    occurredAt: string;
  }>;

export type PersistedWorkflowSnapshot = Readonly<{
  machineId: typeof WORKFLOW_MACHINE_ID;
  machineVersion: typeof WORKFLOW_MACHINE_VERSION;
  state: WorkflowState;
  sequence: number;
  journalHeadHash: string;
  context: WorkflowSnapshotContext;
  effectHash?: string | null;
  effectScope?: string | null;
}>;

export type WorkflowEffectInput = Readonly<{
  id?: string;
  handler: string;
  idempotencyKey: string;
  eventType: string;
  payload: JsonObject;
  availableAt?: Date;
}>;

export type CreateWorkflowRunInput = Readonly<{
  id?: string;
  ownerId: string;
  event: PersistedWorkflowEvent;
  snapshot: PersistedWorkflowSnapshot;
  effects?: readonly WorkflowEffectInput[];
}>;

export type AppendWorkflowInput = Readonly<{
  runId: string;
  ownerId: string;
  expectedSequence: number;
  expectedHeadHash: string;
  event: PersistedWorkflowEvent;
  snapshot: PersistedWorkflowSnapshot;
  effects?: readonly WorkflowEffectInput[];
}>;

export type WorkflowProjection = Readonly<{
  run: WorkflowRun;
  snapshot: WorkflowSnapshot;
  journal: readonly WorkflowJournalEntry[];
}>;

export type WorkflowAppendResult = Readonly<{
  duplicate: boolean;
  projection: WorkflowProjection;
}>;

export type CreateWorkflowApprovalInput = Readonly<{
  id?: string;
  runId: string;
  ownerId: string;
  machineId: typeof WORKFLOW_MACHINE_ID;
  machineVersion: typeof WORKFLOW_MACHINE_VERSION;
  eventVersion: typeof WORKFLOW_EVENT_VERSION;
  snapshotSequence: number;
  journalHeadHash: string;
  effectHash: string;
  effectScope: string;
}>;

export type DecideWorkflowApprovalInput = Readonly<{
  id: string;
  runId: string;
  ownerId: string;
  decidedBy: string;
  decision: "granted" | "rejected";
  reason?: string | null;
}>;
export type DecideWorkflowApprovalAndAppendInput = Readonly<{
  approval: DecideWorkflowApprovalInput;
  append: AppendWorkflowInput;
}>;

export type AddWorkflowEvidenceInput = Readonly<{
  id?: string;
  runId: string;
  ownerId: string;
  kind: string;
  summary: string;
  data: JsonObject;
}>;
export type AddWorkflowEvidenceWithIdInput = AddWorkflowEvidenceInput &
  Readonly<{ id: string }>;

export type AddWorkflowMessageInput = Readonly<{
  idempotencyKey: string;
  runId: string;
  ownerId: string;
  authorId: string | null;
  content: string;
}>;
export type AddWorkflowMessageAndAppendInput = AddWorkflowMessageInput &
  Readonly<{
    id: string;
    event: PersistedWorkflowEvent;
    append: AppendWorkflowInput | null;
  }>;
export type WorkflowMessageAppendResult = Readonly<{
  duplicate: boolean;
  message: WorkflowMessage;
  projection: WorkflowProjection;
}>;
export type CreateWorkflowApprovalWithIdInput = CreateWorkflowApprovalInput &
  Readonly<{ id: string }>;

export type ClaimDueWorkflowEffectsInput = Readonly<{
  handler: string;
  leaseOwner: string;
  limit?: number;
  leaseMilliseconds?: number;
}>;

export type WorkflowEffectLeaseInput = Readonly<{
  id: string;
  leaseOwner: string;
  fence: number;
}>;

export type HeartbeatWorkflowEffectInput = WorkflowEffectLeaseInput &
  Readonly<{ leaseMilliseconds?: number }>;

export type FailWorkflowEffectInput = WorkflowEffectLeaseInput &
  Readonly<{
    error: string;
    retryAt: Date;
  }>;

export type FinalizeWorkflowEffectInput = WorkflowEffectLeaseInput &
  Readonly<{
    ownerId: string;
    append: AppendWorkflowInput;
    evidence: AddWorkflowEvidenceWithIdInput;
    approval?: CreateWorkflowApprovalWithIdInput;
    terminal: "completed" | "dead";
    error?: string;
  }>;

export type WorkflowEffectFinalizationResult =
  | Readonly<{
      status: "applied" | "already-applied";
      projection: WorkflowProjection;
    }>
  | Readonly<{ status: "stale"; projection: null }>;

export type ClaimWorkflowRetainedResourcesInput = Readonly<{
  leaseOwner: string;
  limit?: number;
  leaseMilliseconds?: number;
}>;

export type WorkflowRetainedResourceClaim = Readonly<{
  runId: string;
  ownerId: string;
  evidenceId: string;
  evidenceData: JsonObject;
  leaseOwner: string;
  fence: number;
}>;

export type WorkflowRetainedResourceLeaseInput = Readonly<{
  runId: string;
  leaseOwner: string;
  fence: number;
}>;

export type HeartbeatWorkflowRetainedResourceInput =
  WorkflowRetainedResourceLeaseInput & Readonly<{ leaseMilliseconds?: number }>;

export type ReleaseWorkflowRetainedResourceInput =
  WorkflowRetainedResourceLeaseInput & Readonly<{ retryAt?: Date }>;

export type FailWorkflowRetainedResourceInput =
  WorkflowRetainedResourceLeaseInput & Readonly<{ error: string }>;

export interface WorkflowRepository {
  readonly createRun: (
    input: CreateWorkflowRunInput
  ) => Promise<WorkflowProjection>;
  readonly append: (
    input: AppendWorkflowInput
  ) => Promise<WorkflowAppendResult>;
  readonly listRunsByOwner: (
    ownerId: string,
    options?: Readonly<{
      limit?: number;
      cursor?: string;
      state?: WorkflowState;
    }>
  ) => Promise<readonly WorkflowRun[]>;
  readonly findProjectionByOwner: (
    runId: string,
    ownerId: string
  ) => Promise<WorkflowProjection | null>;
  readonly listProjectionsByOwner: (
    ownerId: string,
    runIds: readonly string[]
  ) => Promise<readonly WorkflowProjection[]>;
  readonly createApproval: (
    input: CreateWorkflowApprovalInput
  ) => Promise<WorkflowApproval>;
  readonly decideApprovalAndAppend: (
    input: DecideWorkflowApprovalAndAppendInput
  ) => Promise<WorkflowAppendResult>;
  readonly addEvidence: (
    input: AddWorkflowEvidenceInput
  ) => Promise<WorkflowEvidence>;
  readonly listEvidenceByOwner: (
    runId: string,
    ownerId: string,
    options?: WorkflowRecordPageOptions
  ) => Promise<WorkflowRecordPage<WorkflowEvidence>>;
  readonly findEvidenceByOwner: (
    id: string,
    runId: string,
    ownerId: string
  ) => Promise<WorkflowEvidence | null>;
  readonly addMessageAndAppend: (
    input: AddWorkflowMessageAndAppendInput
  ) => Promise<WorkflowMessageAppendResult>;
  readonly listMessagesByOwner: (
    runId: string,
    ownerId: string,
    options?: WorkflowRecordPageOptions
  ) => Promise<WorkflowRecordPage<WorkflowMessage>>;
  readonly claimDueEffects: (
    input: ClaimDueWorkflowEffectsInput
  ) => Promise<readonly OutboxEvent[]>;
  readonly heartbeatEffect: (
    input: HeartbeatWorkflowEffectInput
  ) => Promise<boolean>;
  readonly failEffect: (input: FailWorkflowEffectInput) => Promise<boolean>;
  readonly finalizeEffect: (
    input: FinalizeWorkflowEffectInput
  ) => Promise<WorkflowEffectFinalizationResult>;
  readonly claimRetainedResources: (
    input: ClaimWorkflowRetainedResourcesInput
  ) => Promise<readonly WorkflowRetainedResourceClaim[]>;
  readonly heartbeatRetainedResource: (
    input: HeartbeatWorkflowRetainedResourceInput
  ) => Promise<boolean>;
  readonly releaseRetainedResource: (
    input: ReleaseWorkflowRetainedResourceInput
  ) => Promise<boolean>;
  readonly completeRetainedResource: (
    input: WorkflowRetainedResourceLeaseInput
  ) => Promise<boolean>;
  readonly failRetainedResource: (
    input: FailWorkflowRetainedResourceInput
  ) => Promise<boolean>;
}
