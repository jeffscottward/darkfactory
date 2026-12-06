// What: Durable workflow outbox worker with lease heartbeats, OMP execution and bounded recovery.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts, pilot-worker.ts.
import { required } from "../shared/required.ts";
import { isWorkflowError } from "../shared/workflow-error.ts";
import {
  type OmpExecutionResult,
  type OmpPersistenceDisposition,
  OmpWorkspaceCleanupError,
  OmpProcessTerminationError,
} from "../omp/omp.ts";
import {
  type ClaimedWorkflowEffect as ClaimedWorkflowEffectType,
  DEFAULT_WORKFLOW_HEARTBEAT_MS as DEFAULT_WORKFLOW_HEARTBEAT_MS_IMPL,
  DEFAULT_WORKFLOW_LEASE_MS as DEFAULT_WORKFLOW_LEASE_MS_IMPL,
  DEFAULT_WORKFLOW_POLL_MS as DEFAULT_WORKFLOW_POLL_MS_IMPL,
  WORKFLOW_EFFECT_HANDLER_V1 as WORKFLOW_EFFECT_HANDLER_V1_IMPL,
  WORKFLOW_EFFECT_HANDLER_V2 as WORKFLOW_EFFECT_HANDLER_V2_IMPL,
  type WorkflowEffectCompletion as WorkflowEffectCompletionType,
  type WorkflowEffectFailure as WorkflowEffectFailureType,
  type WorkflowEffectHandler as WorkflowEffectHandlerType,
  type WorkflowEffectKind as WorkflowEffectKindType,
  type WorkflowOutboxPort as WorkflowOutboxPortType,
  type WorkflowOutboxWorkerOptions as WorkflowOutboxWorkerOptionsType,
  type WorkflowOutboxWorker as WorkflowOutboxWorkerType,
  WorkflowWorkerConfigurationError as WorkflowWorkerConfigurationErrorImpl,
  type WorkflowWorkerItemResult as WorkflowWorkerItemResultType,
} from "./workflow-worker-types.ts";
import {
  completionFor,
  exceptionFailure,
  failureFor,
  instructionFor,
  planEvidenceFailureFor,
  requirePositiveInteger,
  SAFE_IDENTIFIER,
  sanitizeExecutionResult,
  validateClaim,
  workflowImplementationRecoveryFromEvidenceImpl,
} from "./workflow-worker-validation.ts";

export const WORKFLOW_EFFECT_HANDLER_V1 = WORKFLOW_EFFECT_HANDLER_V1_IMPL;
export const WORKFLOW_EFFECT_HANDLER_V2 = WORKFLOW_EFFECT_HANDLER_V2_IMPL;
export type WorkflowEffectHandler = WorkflowEffectHandlerType;
export const DEFAULT_WORKFLOW_LEASE_MS = DEFAULT_WORKFLOW_LEASE_MS_IMPL;
export const DEFAULT_WORKFLOW_HEARTBEAT_MS = DEFAULT_WORKFLOW_HEARTBEAT_MS_IMPL;
export const DEFAULT_WORKFLOW_POLL_MS = DEFAULT_WORKFLOW_POLL_MS_IMPL;
export type WorkflowEffectKind = WorkflowEffectKindType;
export type ClaimedWorkflowEffect = ClaimedWorkflowEffectType;
export type WorkflowEffectCompletion = WorkflowEffectCompletionType;
export type WorkflowEffectFailure = WorkflowEffectFailureType;
export type WorkflowOutboxPort = WorkflowOutboxPortType;
export type WorkflowWorkerItemResult = WorkflowWorkerItemResultType;
export type WorkflowOutboxWorker = WorkflowOutboxWorkerType;
export type WorkflowOutboxWorkerOptions = WorkflowOutboxWorkerOptionsType;
export const WorkflowWorkerConfigurationError =
  WorkflowWorkerConfigurationErrorImpl;
export type WorkflowWorkerConfigurationError =
  WorkflowWorkerConfigurationErrorImpl;

export const workflowImplementationRecoveryFromEvidence =
  workflowImplementationRecoveryFromEvidenceImpl;

export const createWorkflowOutboxWorker = (
  options: WorkflowOutboxWorkerOptions
): WorkflowOutboxWorker => {
  if (!SAFE_IDENTIFIER.test(options.leaseOwner)) {
    throw new WorkflowWorkerConfigurationError("leaseOwner is invalid");
  }
  if (typeof options.authorizeRepository !== "function") {
    throw new WorkflowWorkerConfigurationError(
      "authorizeRepository is required"
    );
  }
  const leaseMilliseconds = requirePositiveInteger(
    options.leaseMilliseconds ?? DEFAULT_WORKFLOW_LEASE_MS,
    "leaseMilliseconds",
    10 * 60 * 1000
  );
  const heartbeatMilliseconds = requirePositiveInteger(
    options.heartbeatMilliseconds ?? DEFAULT_WORKFLOW_HEARTBEAT_MS,
    "heartbeatMilliseconds",
    leaseMilliseconds
  );
  if (heartbeatMilliseconds >= leaseMilliseconds) {
    throw new WorkflowWorkerConfigurationError(
      "heartbeatMilliseconds must be shorter than the lease"
    );
  }
  const pollMilliseconds = requirePositiveInteger(
    options.pollMilliseconds ?? DEFAULT_WORKFLOW_POLL_MS,
    "pollMilliseconds",
    60_000
  );
  const batchSize = requirePositiveInteger(
    options.batchSize ?? 1,
    "batchSize",
    32
  );

  let running = false;
  let stopping = false;
  let activeRun: Promise<readonly WorkflowWorkerItemResult[]> | null = null;
  let workflowLoop: Promise<void> | null = null;
  let wakeSleep: (() => void) | null = null;
  const activeControllers = new Set<AbortController>();

  const heartbeatInputFor = (claim: ClaimedWorkflowEffect) => ({
    id: claim.id,
    leaseOwner: claim.leaseOwner,
    fenceToken: claim.fenceToken,
    leaseMilliseconds,
  });

  const processClaim = async (
    claim: ClaimedWorkflowEffect
  ): Promise<WorkflowWorkerItemResult> => {
    const failClaimException = async (): Promise<WorkflowWorkerItemResult> => {
      try {
        const persistence = await options.repository.failEffect({
          id: claim.id,
          leaseOwner: claim.leaseOwner,
          fenceToken: claim.fenceToken,
          result: exceptionFailure(),
        });
        const disposition: OmpPersistenceDisposition =
          persistence === true
            ? "persisted"
            : persistence === false
              ? "unpersisted"
              : persistence;
        return Object.freeze({
          id: claim.id,
          status: disposition === "unpersisted" ? "lease-lost" : "failed",
        });
      } catch {
        return Object.freeze({ id: claim.id, status: "lease-lost" });
      }
    };

    try {
      const validated = validateClaim(claim);
      const scope = validated.scope;
      if (claim.leaseOwner !== options.leaseOwner) {
        return Object.freeze({ id: claim.id, status: "lease-lost" });
      }
      if (!options.authorizeRepository(claim.ownerId, scope.repositoryId)) {
        throw new WorkflowWorkerConfigurationError(
          "Workflow repository authorization denied"
        );
      }

      const abortController = new AbortController();
      activeControllers.add(abortController);
      try {
        let leaseLost = false;
        let heartbeatTail = Promise.resolve(true);
        const queueHeartbeat = (): Promise<boolean> => {
          heartbeatTail = heartbeatTail.then(async (stillOwned) => {
            if (!stillOwned) return false;
            try {
              const renewed = await options.repository.heartbeatEffect(
                heartbeatInputFor(claim)
              );
              if (!renewed) {
                leaseLost = true;
                abortController.abort();
              }
              return renewed;
            } catch {
              leaseLost = true;
              abortController.abort();
              return false;
            }
          });
          return heartbeatTail;
        };

        if (!(await queueHeartbeat())) {
          return Object.freeze({ id: claim.id, status: "lease-lost" });
        }

        const heartbeatTimer = setInterval(
          () => void queueHeartbeat(),
          heartbeatMilliseconds
        );
        let result: OmpExecutionResult;
        try {
          const wayfinderTask =
            claim.effectKind === "plan" &&
            claim.taskMetadata?.executionMode === "wayfinder"
              ? claim.taskMetadata
              : null;
          const execution =
            wayfinderTask === null
              ? options.adapter.execute({
                  workspaceId: claim.runId,
                  command: "print",
                  effectKind: claim.effectKind,
                  instruction: instructionFor(claim, scope),
                  cwd: scope.repositoryId,
                  scopePaths: scope.paths,
                  signal: abortController.signal,
                  ...(validated.recovery === undefined
                    ? {}
                    : { recovery: validated.recovery }),
                })
              : options.wayfinderAdapter === undefined
                ? Promise.reject(
                    new WorkflowWorkerConfigurationError(
                      "Wayfinder execution adapter is unavailable"
                    )
                  )
                : options.wayfinderAdapter.execute({
                    workspaceId:
                      wayfinderTask.taskRevision > 1
                        ? claim.effectId
                        : claim.runId,
                    command: "print",
                    effectKind: "plan",
                    cwd: scope.repositoryId,
                    scopePaths: scope.paths,
                    repositoryId: scope.repositoryId,
                    humanRequest: required(
                      wayfinderTask.humanRequest,
                      "Wayfinder human request"
                    ),
                    ...(wayfinderTask.planClarification === undefined
                      ? {}
                      : { planClarification: wayfinderTask.planClarification }),
                    signal: abortController.signal,
                  });
          result = sanitizeExecutionResult(await execution);
        } catch (error) {
          await heartbeatTail;
          if (leaseLost || (stopping && abortController.signal.aborted)) {
            return Object.freeze({ id: claim.id, status: "lease-lost" });
          }
          throw error;
        } finally {
          clearInterval(heartbeatTimer);
        }

        await heartbeatTail;
        if (leaseLost || (stopping && abortController.signal.aborted)) {
          await result.lifecycle?.finalize("unpersisted");
          return Object.freeze({ id: claim.id, status: "lease-lost" });
        }

        const persistFailure = async (
          failure: WorkflowEffectFailure
        ): Promise<WorkflowWorkerItemResult> => {
          const writeFailure = (): Promise<
            boolean | OmpPersistenceDisposition
          > => {
            return options.repository.failEffect({
              id: claim.id,
              leaseOwner: claim.leaseOwner,
              fenceToken: claim.fenceToken,
              result: failure,
            });
          };
          let persistence: boolean | OmpPersistenceDisposition;
          try {
            persistence = await writeFailure();
          } catch {
            try {
              persistence = await writeFailure();
            } catch {
              await result.lifecycle?.finalize("unpersisted");
              return Object.freeze({ id: claim.id, status: "lease-lost" });
            }
          }
          const disposition: OmpPersistenceDisposition =
            persistence === true
              ? "persisted"
              : persistence === false
                ? "unpersisted"
                : persistence;
          await result.lifecycle?.finalize(disposition);
          return Object.freeze({
            id: claim.id,
            status: disposition === "unpersisted" ? "lease-lost" : "failed",
          });
        };

        if (
          result.status === "succeeded" &&
          claim.effectKind === "implement" &&
          (result.change === null || result.change.changedPaths.length === 0)
        ) {
          result = Object.freeze({
            ...result,
            status: "no-changes",
          });
        }

        if (result.status === "succeeded") {
          let completion: WorkflowEffectCompletion;
          try {
            completion = completionFor(
              claim,
              result as OmpExecutionResult & Readonly<{ status: "succeeded" }>
            );
          } catch (error) {
            if (isWorkflowError(error, "PLAN_EVIDENCE")) {
              return persistFailure(planEvidenceFailureFor(result));
            }
            await result.lifecycle?.finalize("unpersisted");
            throw error;
          }

          let completed: boolean;
          try {
            completed = await options.repository.completeEffect({
              id: claim.id,
              leaseOwner: claim.leaseOwner,
              fenceToken: claim.fenceToken,
              result: completion,
            });
          } catch (error) {
            await result.lifecycle?.finalize("unpersisted");
            throw error;
          }
          await result.lifecycle?.finalize(
            completed ? "persisted" : "unpersisted"
          );
          return Object.freeze({
            id: claim.id,
            status: completed ? "completed" : "lease-lost",
          });
        }

        return persistFailure(
          failureFor(
            claim,
            result as OmpExecutionResult &
              Readonly<{
                status: Exclude<OmpExecutionResult["status"], "succeeded">;
              }>
          )
        );
      } finally {
        activeControllers.delete(abortController);
      }
    } catch (error) {
      if (
        error instanceof OmpProcessTerminationError ||
        error instanceof OmpWorkspaceCleanupError
      ) {
        throw error;
      }
      if (stopping) {
        return Object.freeze({ id: claim.id, status: "lease-lost" });
      }
      return failClaimException();
    }
  };

  const performRun = async (): Promise<readonly WorkflowWorkerItemResult[]> => {
    if (stopping) return Object.freeze([]);
    const v2Claims = await options.repository.claimDueEffects({
      handler: WORKFLOW_EFFECT_HANDLER_V2,
      leaseOwner: options.leaseOwner,
      limit: batchSize,
      leaseMilliseconds,
    });
    if (stopping) return Object.freeze([]);
    const remaining = batchSize - v2Claims.length;
    const v1Claims =
      remaining > 0
        ? await options.repository.claimDueEffects({
            handler: WORKFLOW_EFFECT_HANDLER_V1,
            leaseOwner: options.leaseOwner,
            limit: remaining,
            leaseMilliseconds,
          })
        : Object.freeze([]);
    if (stopping) return Object.freeze([]);
    return Promise.all([...v2Claims, ...v1Claims].map(processClaim));
  };

  const runOnce = (): Promise<readonly WorkflowWorkerItemResult[]> => {
    if (activeRun !== null) return activeRun;
    activeRun = performRun().finally(() => {
      activeRun = null;
    });
    return activeRun;
  };

  const sleep = (): Promise<void> =>
    new Promise((resolveSleep) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wakeSleep = null;
        return resolveSleep();
      };
      const timer = setTimeout(finish, pollMilliseconds);
      wakeSleep = finish;
    });

  const runLoop = async (): Promise<void> => {
    while (!stopping) {
      await runOnce();
      if (!stopping) await sleep();
    }
  };

  const start = async (): Promise<void> => {
    if (running) return;
    stopping = false;
    running = true;
    workflowLoop = runLoop().finally(() => {
      running = false;
      workflowLoop = null;
    });
    await Promise.resolve();
  };

  const stop = async (): Promise<void> => {
    stopping = true;
    for (const controller of activeControllers) controller.abort();
    wakeSleep?.();
    await workflowLoop;
    await activeRun;
  };

  return Object.freeze({
    runOnce,
    start,
    stop,
    isRunning: () => running,
  });
};
