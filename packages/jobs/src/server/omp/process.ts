// What: Owned child process-group spawning, bounded output collection and guaranteed tree termination.
// Used by: packages/jobs/src/server/omp/verifier.ts and packages/jobs/src/server/omp/execute.ts.
import { type ChildProcess, spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { sendProcessFilter } from "../sandbox/seccomp.ts";
import {
  modelRelayConfigurationError,
  type OmpExecutionStatus,
  OmpProcessTerminationError,
  OmpRequestError,
  type OmpVerifierRunnerResult,
} from "./constants-and-types.ts";
import { sanitizeOutput } from "./redaction.ts";

const delay = (milliseconds: number): Promise<void> => {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
};

const ownedProcessGroupExists = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
};

const signalOwnedProcessGroup = (
  child: ChildProcess,
  signal: NodeJS.Signals
): void => {
  const pid = child.pid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
    return;
  }
};

export const terminateOwnedProcessTree = async (
  child: ChildProcess,
  shutdownTimeoutMs: number
): Promise<void> => {
  const pid = child.pid;
  signalOwnedProcessGroup(child, "SIGTERM");
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;

  const startedAt = Date.now();
  const killAt = startedAt + Math.max(1, Math.floor(shutdownTimeoutMs / 2));
  const deadline = startedAt + shutdownTimeoutMs;
  while (Date.now() < killAt) {
    if (!ownedProcessGroupExists(pid)) return;
    await delay(Math.min(10, Math.max(1, killAt - Date.now())));
  }

  signalOwnedProcessGroup(child, "SIGKILL");
  while (Date.now() < deadline) {
    if (!ownedProcessGroupExists(pid)) return;
    await delay(Math.min(10, Math.max(1, deadline - Date.now())));
  }
  if (ownedProcessGroupExists(pid)) {
    throw new OmpProcessTerminationError();
  }
};
type OwnedProcessOptions = Readonly<{
  executable: string;
  arguments: readonly string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
  shutdownTimeoutMs: number;
  maximumOutputBytes: number;
  redactions: readonly string[];
  now: () => number;
  startError: string;
  // Extra pipes after stdin/stdout/stderr (fd 3 and up) for `prepare`.
  extraStdio?: number;
  // Linux: the seccomp program, sent on one more pipe after those as soon as
  // the process exists (bwrap reads it before it reports to `prepare`).
  processFilter?: Buffer;
  // Runs once the process exists; a failure stops it and fails closed.
  prepare?: (child: ChildProcess) => Promise<void>;
}>;

export const runOwnedProcess = async (
  options: OwnedProcessOptions
): Promise<OmpVerifierRunnerResult> => {
  if (options.signal?.aborted) {
    return Object.freeze({
      status: "aborted",
      exitCode: null,
      signal: null,
      durationMs: 0,
      output: sanitizeOutput(
        "",
        "",
        options.redactions,
        options.maximumOutputBytes
      ),
    });
  }
  const startedAt = options.now();
  return await new Promise<OmpVerifierRunnerResult>(
    (resolveExecution, rejectExecution) => {
      let settling = false;
      let termination: Promise<void> | undefined;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let capturedBytes = 0;
      let child: ChildProcess;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let abortExecution!: () => void;
      const terminate = async (): Promise<void> => {
        termination ??= terminateOwnedProcessTree(
          child,
          options.shutdownTimeoutMs
        );
        await termination;
      };
      const settle = (
        status: Exclude<OmpExecutionStatus, "no-changes">,
        exitCode: number | null,
        signal: NodeJS.Signals | null
      ): void => {
        if (settling) return;
        settling = true;
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abortExecution);
        void terminate()
          .then(() => {
            return resolveExecution(
              Object.freeze({
                status,
                exitCode,
                signal,
                durationMs: Math.max(0, options.now() - startedAt),
                output: sanitizeOutput(
                  Buffer.concat(stdoutChunks),
                  Buffer.concat(stderrChunks),
                  options.redactions,
                  options.maximumOutputBytes,
                  status === "output-limit"
                ),
              })
            );
          })
          .catch(rejectExecution);
      };
      const capture = (target: Buffer[], chunk: Buffer): void => {
        const remaining = Math.max(
          0,
          options.maximumOutputBytes - capturedBytes
        );
        if (remaining > 0) {
          const captured = chunk.subarray(0, remaining);
          target.push(captured);
          capturedBytes += captured.byteLength;
        }
        if (chunk.byteLength > remaining) {
          settle("output-limit", null, null);
        }
      };

      const extraPipes = options.extraStdio ?? 0;
      try {
        child = spawn(options.executable, [...options.arguments], {
          cwd: options.cwd,
          detached: true,
          env: options.environment,
          shell: false,
          stdio: [
            "ignore",
            "pipe",
            "pipe",
            ...Array.from(
              {
                length:
                  extraPipes + (options.processFilter === undefined ? 0 : 1),
              },
              () => "pipe" as const
            ),
          ],
          windowsHide: true,
        });
      } catch {
        rejectExecution(new OmpRequestError(options.startError));
        return;
      }
      child.stdout?.on("data", (chunk: Buffer) => {
        return capture(stdoutChunks, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        return capture(stderrChunks, chunk);
      });
      child.once("error", () => settle("failed", null, null));
      child.once("close", (code, signal) => {
        if (settling) return;
        return settle(
          code === 0 ? "succeeded" : "failed",
          typeof code === "number" ? code : null,
          signal
        );
      });
      abortExecution = (): void => {
        settle("aborted", null, null);
      };
      options.signal?.addEventListener("abort", abortExecution, { once: true });
      timeout = setTimeout(
        () => settle("timed-out", null, "SIGTERM"),
        options.timeoutMs
      );
      if (options.processFilter !== undefined) {
        // A "pipe" descriptor is a socket, which is writable.
        sendProcessFilter(
          child.stdio[3 + extraPipes] as Writable,
          options.processFilter
        );
      }
      options.prepare?.(child).catch((error: unknown) => {
        if (settling) return;
        settling = true;
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abortExecution);
        void terminate().then(
          () => rejectExecution(modelRelayConfigurationError(error)),
          rejectExecution
        );
      });
    }
  );
};
