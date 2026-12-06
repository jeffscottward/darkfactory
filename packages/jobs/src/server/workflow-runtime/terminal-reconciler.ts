// What: Terminal reconciler disposing retained OMP workspaces for finished or cancelled runs.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts.
import { OmpWorkspaceBusyError } from "../omp/omp.ts";
import type { WorkflowRetainedResourceClaim } from "../workflow-repository/workflow-repository.ts";
import type {
  WorkflowRetainedResourcePort,
  WorkflowTerminalReconciler,
  WorkflowTerminalReconcilerResult,
} from "./types.ts";

export const createWorkflowTerminalReconciler = (
  options: Readonly<{
    repository: WorkflowRetainedResourcePort;
    leaseOwner: string;
    cleanup: (
      claim: WorkflowRetainedResourceClaim,
      signal: AbortSignal
    ) => Promise<void>;
    limit?: number;
    leaseMilliseconds?: number;
    heartbeatMilliseconds?: number;
    now?: () => Date;
  }>
): WorkflowTerminalReconciler => {
  const limit = options.limit ?? 8;
  const leaseMilliseconds = options.leaseMilliseconds ?? 30_000;
  const heartbeatMilliseconds = options.heartbeatMilliseconds ?? 10_000;
  const now = options.now ?? (() => new Date());
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit > 32 ||
    !Number.isSafeInteger(leaseMilliseconds) ||
    leaseMilliseconds <= 1 ||
    leaseMilliseconds > 300_000 ||
    !Number.isSafeInteger(heartbeatMilliseconds) ||
    heartbeatMilliseconds <= 0 ||
    heartbeatMilliseconds >= leaseMilliseconds
  ) {
    throw new TypeError("Invalid retained resource reconciler bounds");
  }
  let stopping = false;
  let activeRun: Promise<readonly WorkflowTerminalReconcilerResult[]> | null =
    null;
  const activeControllers = new Set<AbortController>();
  const processClaim = async (
    claim: WorkflowRetainedResourceClaim
  ): Promise<
    Readonly<{
      result?: WorkflowTerminalReconcilerResult;
      persistenceError?: unknown;
    }>
  > => {
    const abortController = new AbortController();
    activeControllers.add(abortController);
    let leaseLost = false;
    let heartbeatTail = Promise.resolve(true);
    const queueHeartbeat = (): Promise<boolean> => {
      heartbeatTail = heartbeatTail.then(async (stillOwned) => {
        if (!stillOwned) return false;
        try {
          const renewed = await options.repository.heartbeatRetainedResource({
            runId: claim.runId,
            leaseOwner: claim.leaseOwner,
            fence: claim.fence,
            leaseMilliseconds,
          });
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
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatsStopped = false;
    const stopHeartbeats = async (): Promise<void> => {
      heartbeatsStopped = true;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      await heartbeatTail;
    };
    try {
      if (!(await queueHeartbeat())) return Object.freeze({});
      heartbeatTimer = setInterval(() => {
        if (!heartbeatsStopped) {
          return void queueHeartbeat();
        }
        return;
      }, heartbeatMilliseconds);
      await options.cleanup(claim, abortController.signal);
      await stopHeartbeats();
      if (leaseLost) return Object.freeze({});
      const completed = await options.repository.completeRetainedResource({
        runId: claim.runId,
        leaseOwner: claim.leaseOwner,
        fence: claim.fence,
      });
      return completed
        ? Object.freeze({
            result: Object.freeze({
              runId: claim.runId,
              status: "completed" as const,
            }),
          })
        : Object.freeze({});
    } catch (error) {
      await stopHeartbeats();
      if (leaseLost) return Object.freeze({});
      const release = async (
        retryAt?: Date
      ): Promise<Readonly<{ persistenceError?: unknown }>> => {
        try {
          await options.repository.releaseRetainedResource({
            runId: claim.runId,
            leaseOwner: claim.leaseOwner,
            fence: claim.fence,
            ...(retryAt === undefined ? {} : { retryAt }),
          });
          return Object.freeze({});
        } catch (persistenceError) {
          return Object.freeze({ persistenceError });
        }
      };
      if (stopping || abortController.signal.aborted) return release();
      if (error instanceof OmpWorkspaceBusyError) {
        return release(new Date(now().getTime() + heartbeatMilliseconds));
      }
      const message =
        error instanceof Error
          ? error.message
          : "OMP retained resource cleanup failed";
      try {
        await options.repository.failRetainedResource({
          runId: claim.runId,
          leaseOwner: claim.leaseOwner,
          fence: claim.fence,
          error: message,
        });
        return Object.freeze({});
      } catch (persistenceError) {
        return Object.freeze({ persistenceError });
      }
    } finally {
      await stopHeartbeats();
      activeControllers.delete(abortController);
    }
  };
  const performRun = async (): Promise<
    readonly WorkflowTerminalReconcilerResult[]
  > => {
    if (stopping) return Object.freeze([]);
    const claims = await options.repository.claimRetainedResources({
      leaseOwner: options.leaseOwner,
      limit,
      leaseMilliseconds,
    });
    if (stopping) return Object.freeze([]);
    const settled = await Promise.all(claims.map(processClaim));
    const failed = settled.find((item) => item.persistenceError !== undefined);
    if (failed?.persistenceError !== undefined) throw failed.persistenceError;
    return Object.freeze(
      settled.flatMap((item) => {
        return item.result === undefined ? [] : [item.result];
      })
    );
  };
  const runOnce = (): Promise<readonly WorkflowTerminalReconcilerResult[]> => {
    if (activeRun !== null) return activeRun;
    activeRun = performRun().finally(() => {
      activeRun = null;
    });
    return activeRun;
  };
  const stop = async (): Promise<void> => {
    stopping = true;
    for (const controller of activeControllers) controller.abort();
    await activeRun;
  };
  return Object.freeze({ runOnce, stop });
};
