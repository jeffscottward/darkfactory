// What: Public entrypoint for the durable PostgreSQL workflow repository.
// Used by: packages/jobs/src/server/workflow-runtime.ts, pilot-worker.ts, packages/operator.
import type { DatabaseExecutor } from "@darkfactory/db/server";
import {
  canonicalWorkflowJson as canonicalWorkflowJsonImpl,
  hashWorkflowJournalEntryV1 as hashWorkflowJournalEntryV1Impl,
  resolveOptions,
} from "./workflow-repository/codec.ts";
import {
  decodeWorkflowRunsCursor as decodeWorkflowRunsCursorImpl,
  encodeWorkflowRunsCursor as encodeWorkflowRunsCursorImpl,
} from "./workflow-repository/cursors.ts";
import { createFinalizeEffectOperation } from "./workflow-repository/finalize-effect.ts";
import { createWorkflowOutboxOperations } from "./workflow-repository/outbox-operations.ts";
import { createWorkflowRecordOperations } from "./workflow-repository/record-operations.ts";
import { createWorkflowRunOperations } from "./workflow-repository/run-operations.ts";
import {
  type AddWorkflowEvidenceInput as AddWorkflowEvidenceInputType,
  type AddWorkflowEvidenceWithIdInput as AddWorkflowEvidenceWithIdInputType,
  type AddWorkflowMessageAndAppendInput as AddWorkflowMessageAndAppendInputType,
  type AddWorkflowMessageInput as AddWorkflowMessageInputType,
  type AppendWorkflowInput as AppendWorkflowInputType,
  type ClaimDueWorkflowEffectsInput as ClaimDueWorkflowEffectsInputType,
  type ClaimWorkflowRetainedResourcesInput as ClaimWorkflowRetainedResourcesInputType,
  type CreateWorkflowApprovalInput as CreateWorkflowApprovalInputType,
  type CreateWorkflowApprovalWithIdInput as CreateWorkflowApprovalWithIdInputType,
  type CreateWorkflowRunInput as CreateWorkflowRunInputType,
  type DecideWorkflowApprovalAndAppendInput as DecideWorkflowApprovalAndAppendInputType,
  type DecideWorkflowApprovalInput as DecideWorkflowApprovalInputType,
  type FailWorkflowEffectInput as FailWorkflowEffectInputType,
  type FailWorkflowRetainedResourceInput as FailWorkflowRetainedResourceInputType,
  type FinalizeWorkflowEffectInput as FinalizeWorkflowEffectInputType,
  type HeartbeatWorkflowEffectInput as HeartbeatWorkflowEffectInputType,
  type HeartbeatWorkflowRetainedResourceInput as HeartbeatWorkflowRetainedResourceInputType,
  MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL as MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL_IMPL,
  MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER as MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER_IMPL,
  MAX_WORKFLOW_MESSAGES_PER_RUN as MAX_WORKFLOW_MESSAGES_PER_RUN_IMPL,
  MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER as MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER_IMPL,
  type PersistedWorkflowEvent as PersistedWorkflowEventType,
  type PersistedWorkflowSnapshot as PersistedWorkflowSnapshotType,
  type ReleaseWorkflowRetainedResourceInput as ReleaseWorkflowRetainedResourceInputType,
  StaleWorkflowApprovalError as StaleWorkflowApprovalErrorImpl,
  WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS as WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS_IMPL,
  type WorkflowAppendResult as WorkflowAppendResultType,
  WorkflowConcurrencyError as WorkflowConcurrencyErrorImpl,
  type WorkflowEffectFinalizationResult as WorkflowEffectFinalizationResultType,
  type WorkflowEffectInput as WorkflowEffectInputType,
  type WorkflowEffectLeaseInput as WorkflowEffectLeaseInputType,
  type WorkflowMessageAppendResult as WorkflowMessageAppendResultType,
  WorkflowMessageCapacityError as WorkflowMessageCapacityErrorImpl,
  WorkflowPersistenceInputError as WorkflowPersistenceInputErrorImpl,
  WorkflowProjectionIntegrityError as WorkflowProjectionIntegrityErrorImpl,
  type WorkflowProjection as WorkflowProjectionType,
  type WorkflowRecordPageOptions as WorkflowRecordPageOptionsType,
  type WorkflowRecordPage as WorkflowRecordPageType,
  type WorkflowRepositoryOptions as WorkflowRepositoryOptionsType,
  type WorkflowRepository as WorkflowRepositoryType,
  type WorkflowRetainedResourceClaim as WorkflowRetainedResourceClaimType,
  type WorkflowRetainedResourceLeaseInput as WorkflowRetainedResourceLeaseInputType,
  WorkflowRunCapacityError as WorkflowRunCapacityErrorImpl,
  WorkflowRunNotFoundError as WorkflowRunNotFoundErrorImpl,
  WorkflowRunSubmissionRateError as WorkflowRunSubmissionRateErrorImpl,
  type WorkflowRunsCursorKey as WorkflowRunsCursorKeyType,
  WorkflowRunTerminalError as WorkflowRunTerminalErrorImpl,
} from "./workflow-repository/types.ts";

export const MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER =
  MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER_IMPL;
export const MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL =
  MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL_IMPL;
export const WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS =
  WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS_IMPL;
export const MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER =
  MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER_IMPL;
export const MAX_WORKFLOW_MESSAGES_PER_RUN = MAX_WORKFLOW_MESSAGES_PER_RUN_IMPL;

export const WorkflowPersistenceInputError = WorkflowPersistenceInputErrorImpl;
export type WorkflowPersistenceInputError = WorkflowPersistenceInputErrorImpl;
export const WorkflowRunNotFoundError = WorkflowRunNotFoundErrorImpl;
export type WorkflowRunNotFoundError = WorkflowRunNotFoundErrorImpl;
export const WorkflowRunCapacityError = WorkflowRunCapacityErrorImpl;
export type WorkflowRunCapacityError = WorkflowRunCapacityErrorImpl;
export const WorkflowRunSubmissionRateError =
  WorkflowRunSubmissionRateErrorImpl;
export type WorkflowRunSubmissionRateError = WorkflowRunSubmissionRateErrorImpl;
export const WorkflowConcurrencyError = WorkflowConcurrencyErrorImpl;
export type WorkflowConcurrencyError = WorkflowConcurrencyErrorImpl;
export const WorkflowRunTerminalError = WorkflowRunTerminalErrorImpl;
export type WorkflowRunTerminalError = WorkflowRunTerminalErrorImpl;
export const WorkflowMessageCapacityError = WorkflowMessageCapacityErrorImpl;
export type WorkflowMessageCapacityError = WorkflowMessageCapacityErrorImpl;
export const WorkflowProjectionIntegrityError =
  WorkflowProjectionIntegrityErrorImpl;
export type WorkflowProjectionIntegrityError =
  WorkflowProjectionIntegrityErrorImpl;
export const StaleWorkflowApprovalError = StaleWorkflowApprovalErrorImpl;
export type StaleWorkflowApprovalError = StaleWorkflowApprovalErrorImpl;

export type WorkflowRepositoryOptions = WorkflowRepositoryOptionsType;
export type WorkflowRunsCursorKey = WorkflowRunsCursorKeyType;
export type WorkflowRecordPageOptions = WorkflowRecordPageOptionsType;
export type WorkflowRecordPage<Item> = WorkflowRecordPageType<Item>;
export type PersistedWorkflowEvent = PersistedWorkflowEventType;
export type PersistedWorkflowSnapshot = PersistedWorkflowSnapshotType;
export type WorkflowEffectInput = WorkflowEffectInputType;
export type CreateWorkflowRunInput = CreateWorkflowRunInputType;
export type AppendWorkflowInput = AppendWorkflowInputType;
export type WorkflowProjection = WorkflowProjectionType;
export type WorkflowAppendResult = WorkflowAppendResultType;
export type CreateWorkflowApprovalInput = CreateWorkflowApprovalInputType;
export type DecideWorkflowApprovalInput = DecideWorkflowApprovalInputType;
export type DecideWorkflowApprovalAndAppendInput =
  DecideWorkflowApprovalAndAppendInputType;
export type AddWorkflowEvidenceInput = AddWorkflowEvidenceInputType;
export type AddWorkflowEvidenceWithIdInput = AddWorkflowEvidenceWithIdInputType;
export type AddWorkflowMessageInput = AddWorkflowMessageInputType;
export type AddWorkflowMessageAndAppendInput =
  AddWorkflowMessageAndAppendInputType;
export type WorkflowMessageAppendResult = WorkflowMessageAppendResultType;
export type CreateWorkflowApprovalWithIdInput =
  CreateWorkflowApprovalWithIdInputType;
export type ClaimDueWorkflowEffectsInput = ClaimDueWorkflowEffectsInputType;
export type WorkflowEffectLeaseInput = WorkflowEffectLeaseInputType;
export type HeartbeatWorkflowEffectInput = HeartbeatWorkflowEffectInputType;
export type FailWorkflowEffectInput = FailWorkflowEffectInputType;
export type FinalizeWorkflowEffectInput = FinalizeWorkflowEffectInputType;
export type WorkflowEffectFinalizationResult =
  WorkflowEffectFinalizationResultType;
export type ClaimWorkflowRetainedResourcesInput =
  ClaimWorkflowRetainedResourcesInputType;
export type WorkflowRetainedResourceClaim = WorkflowRetainedResourceClaimType;
export type WorkflowRetainedResourceLeaseInput =
  WorkflowRetainedResourceLeaseInputType;
export type HeartbeatWorkflowRetainedResourceInput =
  HeartbeatWorkflowRetainedResourceInputType;
export type ReleaseWorkflowRetainedResourceInput =
  ReleaseWorkflowRetainedResourceInputType;
export type FailWorkflowRetainedResourceInput =
  FailWorkflowRetainedResourceInputType;
export type WorkflowRepository = WorkflowRepositoryType;

export const encodeWorkflowRunsCursor = encodeWorkflowRunsCursorImpl;
export const decodeWorkflowRunsCursor = decodeWorkflowRunsCursorImpl;
export const canonicalWorkflowJson = canonicalWorkflowJsonImpl;
export const hashWorkflowJournalEntryV1 = hashWorkflowJournalEntryV1Impl;

export const createWorkflowRepository = (
  database: DatabaseExecutor,
  options: WorkflowRepositoryOptions = {}
): WorkflowRepository => {
  const resolved = resolveOptions(options);
  return Object.freeze({
    ...createWorkflowRunOperations(database, resolved),
    ...createWorkflowRecordOperations(database, resolved),
    ...createWorkflowOutboxOperations(database),
    ...createFinalizeEffectOperation(database, resolved),
  });
};
