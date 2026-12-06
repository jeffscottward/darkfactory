import { createWorkflowOutboxWorker } from "./workflow-worker.ts";
import {
  type WorkflowWorkerItemResult,
  workflowImplementationRecoveryFromEvidence,
} from "./workflow-worker.ts";
import { createWorkflowApplication as createWorkflowApplicationImpl } from "./workflow-runtime/application.ts";
import { createWorkflowRepositoryOutboxAdapter as createWorkflowRepositoryOutboxAdapterImpl } from "./workflow-runtime/outbox-adapter.ts";
import { createWorkflowTerminalReconciler as createWorkflowTerminalReconcilerImpl } from "./workflow-runtime/terminal-reconciler.ts";
import {
  type VerifiedWorkflowProjection as VerifiedWorkflowProjectionType,
  type WorkflowApplicationOptions as WorkflowApplicationOptionsType,
  type WorkflowApplication as WorkflowApplicationType,
  type WorkflowCompletionMetadata as WorkflowCompletionMetadataType,
  WorkflowProjectionVerificationError as WorkflowProjectionVerificationErrorImpl,
  type WorkflowRepositoryOutboxAdapterOptions as WorkflowRepositoryOutboxAdapterOptionsType,
  type WorkflowRetainedResourcePort as WorkflowRetainedResourcePortType,
  type WorkflowRuntimeOptions as WorkflowRuntimeOptionsType,
  type WorkflowRuntime as WorkflowRuntimeType,
  type WorkflowTerminalReconcilerResult as WorkflowTerminalReconcilerResultType,
  type WorkflowTerminalReconciler as WorkflowTerminalReconcilerType,
} from "./workflow-runtime/types.ts";
import { workflowApprovalIdFor as workflowApprovalIdForImpl } from "./workflow-runtime/verification.ts";

export const WorkflowProjectionVerificationError =
  WorkflowProjectionVerificationErrorImpl;
export type WorkflowProjectionVerificationError =
  WorkflowProjectionVerificationErrorImpl;

export type VerifiedWorkflowProjection = VerifiedWorkflowProjectionType;
export type WorkflowCompletionMetadata = WorkflowCompletionMetadataType;
export type WorkflowApplication = WorkflowApplicationType;
export type WorkflowApplicationOptions = WorkflowApplicationOptionsType;
export type WorkflowRepositoryOutboxAdapterOptions =
  WorkflowRepositoryOutboxAdapterOptionsType;
export type WorkflowRetainedResourcePort = WorkflowRetainedResourcePortType;
export type WorkflowTerminalReconcilerResult =
  WorkflowTerminalReconcilerResultType;
export type WorkflowTerminalReconciler = WorkflowTerminalReconcilerType;
export type WorkflowRuntimeOptions = WorkflowRuntimeOptionsType;
export type WorkflowRuntime = WorkflowRuntimeType;

export const workflowApprovalIdFor = workflowApprovalIdForImpl;
export const createWorkflowApplication = createWorkflowApplicationImpl;
export const createWorkflowRepositoryOutboxAdapter =
  createWorkflowRepositoryOutboxAdapterImpl;
export const createWorkflowTerminalReconciler =
  createWorkflowTerminalReconcilerImpl;

export const createWorkflowRuntime = (
  options: WorkflowRuntimeOptions
): WorkflowRuntime => {
  const application = createWorkflowApplication(options.repository, options);
  const outbox = createWorkflowRepositoryOutboxAdapter({
    repository: options.repository,
    application,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const worker = createWorkflowOutboxWorker({
    repository: outbox,
    adapter: options.adapter,
    ...(options.wayfinderAdapter === undefined
      ? {}
      : { wayfinderAdapter: options.wayfinderAdapter }),
    leaseOwner: options.leaseOwner,
    authorizeRepository: options.authorizeRepository,
    ...(options.leaseMilliseconds === undefined
      ? {}
      : { leaseMilliseconds: options.leaseMilliseconds }),
    ...(options.heartbeatMilliseconds === undefined
      ? {}
      : { heartbeatMilliseconds: options.heartbeatMilliseconds }),
    ...(options.batchSize === undefined
      ? {}
      : { batchSize: options.batchSize }),
  });
  const reconciler = createWorkflowTerminalReconciler({
    repository: options.repository,
    leaseOwner: options.leaseOwner,
    ...(options.now === undefined ? {} : { now: options.now }),
    cleanup: async (claim, signal) => {
      const recovered = workflowImplementationRecoveryFromEvidence(
        claim.evidenceData
      );
      return await options.adapter.cleanupRetainedWorkspace({
        cwd: recovered.scope.repositoryId,
        recovery: recovered.recovery,
        signal,
      });
    },
    ...(options.cleanupLeaseMilliseconds === undefined
      ? {}
      : { leaseMilliseconds: options.cleanupLeaseMilliseconds }),
    ...(options.cleanupBatchSize === undefined
      ? {}
      : { limit: options.cleanupBatchSize }),
    ...(options.cleanupHeartbeatMilliseconds === undefined
      ? {}
      : { heartbeatMilliseconds: options.cleanupHeartbeatMilliseconds }),
  });
  let stopping = false;
  let activeRun: Promise<readonly WorkflowWorkerItemResult[]> | null = null;
  const runOnce = (): Promise<readonly WorkflowWorkerItemResult[]> => {
    if (activeRun !== null) return activeRun;
    if (stopping) return Promise.resolve(Object.freeze([]));
    activeRun = (async () => {
      const [workerResults] = await Promise.all([
        worker.runOnce(),
        reconciler.runOnce(),
      ]);
      return workerResults;
    })().finally(() => {
      activeRun = null;
    });
    return activeRun;
  };
  const stop = async (): Promise<void> => {
    stopping = true;
    const running = activeRun;
    const settled = await Promise.allSettled([
      worker.stop(),
      reconciler.stop(),
      running ?? Promise.resolve(),
    ]);
    const errors = settled.flatMap((result) => {
      return result.status === "rejected" ? [result.reason] : [];
    });
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "Workflow runtime shutdown failed");
    }
  };
  return Object.freeze({
    application,
    runOnce,
    stop,
  });
};
