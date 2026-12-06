// What: Bounded disposal of retained OMP implementation workspaces after persistence or cancellation.
// Used by: packages/jobs/src/server/omp/execute.ts.
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { isGroupOrOtherAccessible } from "../shared/posix-mode.ts";
import {
  OMP_WORKTREES_DIRECTORY,
  OmpConfigurationError,
  OmpRequestError,
  type OmpRetainedWorkspaceCleanupRequest,
  OmpWorkspaceCleanupError,
  pathExists,
} from "./constants-and-types.ts";
import { decodeOmpImplementationArtifact } from "./implementation-artifact.ts";
import { isContainedPath, resolveExecutionCwd } from "./paths.ts";
import { repositoryProgramConfigOverrides, runGit } from "./sandbox.ts";
import {
  acquireWorkspaceLock,
  ownershipMarkerPathFor,
  requireCleanupActive,
  requireOwnershipMarker,
} from "./workspace-lock.ts";
import { disposeOwnedWorktree } from "./worktree.ts";

export const createCleanupRetainedWorkspace = (
  config: Readonly<{
    repositoriesRoot: string;
    shutdownTimeoutMs: number;
  }>
) => {
  const { repositoriesRoot, shutdownTimeoutMs } = config;
  const cleanupRetainedWorkspace = async (
    request: OmpRetainedWorkspaceCleanupRequest
  ): Promise<void> => {
    const recovery = decodeOmpImplementationArtifact(
      request.recovery.artifact,
      request.recovery.changeHash
    );
    if (
      request.deadlineAtMs !== undefined &&
      (!Number.isSafeInteger(request.deadlineAtMs) || request.deadlineAtMs <= 0)
    ) {
      throw new OmpRequestError("OMP workspace cleanup deadline is invalid");
    }
    const deadlineAtMs = Math.min(
      request.deadlineAtMs ?? Number.MAX_SAFE_INTEGER,
      Date.now() + shutdownTimeoutMs
    );
    requireCleanupActive(request.signal, deadlineAtMs);
    const sourceCwd = await resolveExecutionCwd(repositoriesRoot, request.cwd);
    if (!(await pathExists(OMP_WORKTREES_DIRECTORY))) return;
    const worktreesRoot = await realpath(OMP_WORKTREES_DIRECTORY);
    const rootStat = await stat(worktreesRoot);
    if (!rootStat.isDirectory() || isGroupOrOtherAccessible(rootStat.mode)) {
      throw new OmpConfigurationError("OMP worktree root is insecure");
    }
    const workspaceCwd = join(worktreesRoot, recovery.workspaceKey);
    const markerPath = ownershipMarkerPathFor(workspaceCwd);
    const lockDirectory = `${workspaceCwd}.lock`;
    const workspacePresent = await pathExists(workspaceCwd);
    const markerPresent = await pathExists(markerPath);
    const lockPresent = await pathExists(lockDirectory);
    if (!(workspacePresent || markerPresent || lockPresent)) return;
    if (workspacePresent !== markerPresent) {
      throw new OmpRequestError("OMP workspace cleanup ownership changed");
    }

    const sourceReadBoundary = Object.freeze({
      readablePaths: Object.freeze([sourceCwd]),
      writablePaths: Object.freeze([]),
    });
    const gitExecution = Object.freeze({
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      deadlineAtMs,
    });
    const repositoryConfigOverrides = await repositoryProgramConfigOverrides(
      sourceCwd,
      sourceReadBoundary,
      gitExecution
    );
    const sourceTopLevel = await realpath(
      await runGit(
        ["rev-parse", "--show-toplevel"],
        sourceCwd,
        sourceReadBoundary,
        repositoryConfigOverrides,
        gitExecution
      )
    );
    if (sourceTopLevel !== sourceCwd) {
      throw new OmpRequestError("OMP cwd must be a git worktree root");
    }
    const sourceGitDirectory = await realpath(
      await runGit(
        ["rev-parse", "--absolute-git-dir"],
        sourceCwd,
        sourceReadBoundary,
        repositoryConfigOverrides,
        gitExecution
      )
    );
    if (!isContainedPath(sourceCwd, sourceGitDirectory)) {
      throw new OmpRequestError("OMP source git directory is invalid");
    }

    requireCleanupActive(request.signal, deadlineAtMs);
    const lock = await acquireWorkspaceLock(lockDirectory, recovery.ownerNonce);
    try {
      if (
        !((await pathExists(workspaceCwd)) || (await pathExists(markerPath)))
      ) {
        await lock.release();
        return;
      }
      await requireOwnershipMarker(
        sourceCwd,
        workspaceCwd,
        request.recovery.artifact
      );
      await disposeOwnedWorktree({
        lock,
        sourceCwd,
        sourceGitDirectory,
        sourceHead: recovery.sourceHead,
        worktreesRoot,
        workspaceCwd,
        workspaceKey: recovery.workspaceKey,
        ownerNonce: recovery.ownerNonce,
        repositoryConfigOverrides,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        deadlineAtMs,
      });
    } catch (error) {
      try {
        await lock.release();
      } catch {
        throw new OmpWorkspaceCleanupError();
      }
      throw error;
    }
  };
  return cleanupRetainedWorkspace;
};
