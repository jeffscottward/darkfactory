// What: Ephemeral OMP git worktree preparation and bounded disposal.
// Used by: packages/jobs/src/server/omp/execute.ts, omp/verifier.ts, omp/retained-cleanup.ts.
import { createHash } from "node:crypto";
import { mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { isGroupOrOtherAccessible } from "../shared/posix-mode.ts";
import {
  type DecodedOmpImplementationArtifact,
  MAX_OMP_MANIFEST_ENTRIES,
  OMP_WORKTREES_DIRECTORY,
  OmpConfigurationError,
  type OmpEffectKind,
  type OmpImplementationArtifact,
  OmpRequestError,
  type OmpWorktree,
  pathExists,
  releaseWithoutMaskingProcessTermination,
  SOURCE_HEAD_PATTERN,
  type WorkspaceLock,
} from "./constants-and-types.ts";
import { isContainedPath } from "./paths.ts";
import { repositoryProgramConfigOverrides, runGit } from "./sandbox.ts";
import {
  acquireWorkspaceLock,
  ownershipMarkerPathFor,
  persistOwnershipMarker,
  readOwnershipMarker,
  requireCleanupActive,
} from "./workspace-lock.ts";

export const disposeOwnedWorktree = async (
  input: Readonly<{
    lock: WorkspaceLock;
    sourceCwd: string;
    sourceGitDirectory: string;
    sourceHead: string;
    worktreesRoot: string;
    workspaceCwd: string;
    workspaceKey: string;
    ownerNonce: string;
    repositoryConfigOverrides: readonly string[];
    signal?: AbortSignal;
    deadlineAtMs?: number;
  }>
): Promise<void> => {
  requireCleanupActive(input.signal, input.deadlineAtMs);
  if (!(await input.lock.owns())) {
    throw new OmpRequestError("OMP workspace cleanup ownership changed");
  }
  const marker = await readOwnershipMarker(input.workspaceCwd);
  if (
    marker !== null &&
    (marker.workspaceKey !== input.workspaceKey ||
      marker.ownerNonce !== input.ownerNonce ||
      marker.sourceHead !== input.sourceHead ||
      marker.sourceCwdDigest !==
        createHash("sha256").update(input.sourceCwd).digest("hex"))
  ) {
    throw new OmpRequestError("OMP workspace cleanup ownership changed");
  }
  const cleanupBoundary = Object.freeze({
    readablePaths: Object.freeze([
      input.sourceCwd,
      input.sourceGitDirectory,
      input.worktreesRoot,
    ]),
    writablePaths: Object.freeze([
      input.sourceGitDirectory,
      input.worktreesRoot,
    ]),
  });
  requireCleanupActive(input.signal, input.deadlineAtMs);
  const gitExecution = Object.freeze({
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.deadlineAtMs === undefined
      ? {}
      : { deadlineAtMs: input.deadlineAtMs }),
  });
  let disposalError: unknown;
  try {
    if (await pathExists(input.workspaceCwd)) {
      const canonicalWorkspace = await realpath(input.workspaceCwd);
      if (
        canonicalWorkspace !== input.workspaceCwd ||
        !isContainedPath(input.worktreesRoot, canonicalWorkspace)
      ) {
        throw new OmpRequestError("OMP workspace cleanup path is invalid");
      }
      const workspaceTopLevel = await realpath(
        await runGit(
          ["rev-parse", "--show-toplevel"],
          canonicalWorkspace,
          cleanupBoundary,
          input.repositoryConfigOverrides,
          gitExecution
        )
      );
      const workspaceHead = await runGit(
        ["rev-parse", "HEAD"],
        canonicalWorkspace,
        cleanupBoundary,
        input.repositoryConfigOverrides,
        gitExecution
      );
      if (
        workspaceTopLevel !== canonicalWorkspace ||
        workspaceHead !== input.sourceHead
      ) {
        throw new OmpRequestError("OMP workspace cleanup identity changed");
      }
      await runGit(
        ["worktree", "remove", "--force", canonicalWorkspace],
        input.sourceCwd,
        cleanupBoundary,
        input.repositoryConfigOverrides,
        gitExecution
      );
    }

    const entries = await readdir(input.worktreesRoot);
    if (entries.length > MAX_OMP_MANIFEST_ENTRIES) {
      throw new OmpRequestError("OMP worktree cleanup root is oversized");
    }
    const baselinePattern = new RegExp(
      `^${basename(input.workspaceCwd)}\\.baseline-[a-f0-9]{64}\\.json$`,
      "u"
    );
    for (const entry of entries) {
      if (baselinePattern.test(entry)) {
        if (!(await input.lock.owns())) {
          throw new OmpRequestError("OMP workspace cleanup ownership changed");
        }
        await rm(join(input.worktreesRoot, entry), { force: true });
      }
    }
    if (marker !== null) {
      if (!(await input.lock.owns())) {
        throw new OmpRequestError("OMP workspace cleanup ownership changed");
      }
      await rm(ownershipMarkerPathFor(input.workspaceCwd), { force: true });
    }
    await runGit(
      ["worktree", "prune"],
      input.sourceCwd,
      cleanupBoundary,
      input.repositoryConfigOverrides,
      gitExecution
    );
  } catch (error) {
    disposalError = error;
    throw error;
  } finally {
    await releaseWithoutMaskingProcessTermination(
      input.lock.release,
      disposalError
    );
  }
};

export const prepareWorktree = async (
  sourceCwd: string,
  workspaceId: string,
  effectKind: OmpEffectKind,
  recovery?: DecodedOmpImplementationArtifact
): Promise<OmpWorktree> => {
  if (
    Buffer.byteLength(workspaceId) === 0 ||
    Buffer.byteLength(workspaceId) > 256 ||
    /[\u0000-\u001F\u007F]/u.test(workspaceId)
  ) {
    throw new OmpRequestError("OMP workspace id is invalid");
  }
  await mkdir(OMP_WORKTREES_DIRECTORY, { mode: 0o700, recursive: true });
  const worktreesRoot = await realpath(OMP_WORKTREES_DIRECTORY);
  const rootStat = await stat(worktreesRoot);
  if (!rootStat.isDirectory() || isGroupOrOtherAccessible(rootStat.mode)) {
    throw new OmpConfigurationError("OMP worktree root is insecure");
  }

  const sourceReadBoundary = Object.freeze({
    readablePaths: Object.freeze([sourceCwd]),
    writablePaths: Object.freeze([]),
  });
  const repositoryConfigOverrides = await repositoryProgramConfigOverrides(
    sourceCwd,
    sourceReadBoundary
  );
  const sourceTopLevel = await realpath(
    await runGit(
      ["rev-parse", "--show-toplevel"],
      sourceCwd,
      sourceReadBoundary,
      repositoryConfigOverrides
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
      repositoryConfigOverrides
    )
  );
  if (!isContainedPath(sourceCwd, sourceGitDirectory)) {
    throw new OmpRequestError("OMP source git directory is invalid");
  }
  const currentSourceHead = await runGit(
    ["rev-parse", "HEAD"],
    sourceCwd,
    sourceReadBoundary,
    repositoryConfigOverrides
  );
  if (!SOURCE_HEAD_PATTERN.test(currentSourceHead)) {
    throw new OmpRequestError("OMP source revision is invalid");
  }
  const sourceHead = recovery?.sourceHead ?? currentSourceHead;
  if (
    (
      await runGit(
        ["status", "--porcelain", "--untracked-files=all"],
        sourceCwd,
        sourceReadBoundary,
        repositoryConfigOverrides
      )
    ).length > 0
  ) {
    throw new OmpRequestError("OMP source worktree must be clean");
  }

  const workspaceKey = createHash("sha256")
    .update(`${sourceCwd}\0${workspaceId}`)
    .digest("hex");
  if (recovery !== undefined && recovery.workspaceKey !== workspaceKey) {
    throw new OmpRequestError("OMP workspace recovery identity changed");
  }
  const workspaceCwd = join(worktreesRoot, workspaceKey);
  const lockDirectory = `${workspaceCwd}.lock`;
  const lock = await acquireWorkspaceLock(lockDirectory, recovery?.ownerNonce);
  const ownerNonce = recovery?.ownerNonce ?? lock.nonce;
  const release = lock.release;
  const dispose = () =>
    disposeOwnedWorktree({
      lock,
      sourceCwd,
      sourceGitDirectory,
      sourceHead,
      worktreesRoot,
      workspaceCwd,
      workspaceKey,
      ownerNonce,
      repositoryConfigOverrides,
    });

  const persistOwnership = (
    artifact: OmpImplementationArtifact
  ): Promise<void> => {
    return persistOwnershipMarker(sourceCwd, workspaceCwd, artifact);
  };

  try {
    if (!(await pathExists(workspaceCwd))) {
      await runGit(
        ["worktree", "add", "--detach", workspaceCwd, sourceHead],
        sourceCwd,
        Object.freeze({
          readablePaths: Object.freeze([sourceCwd, worktreesRoot]),
          writablePaths: Object.freeze([sourceGitDirectory, worktreesRoot]),
        }),
        repositoryConfigOverrides,
        Object.freeze({ allowFork: true })
      );
    }
    const canonicalWorkspace = await realpath(workspaceCwd);
    if (!isContainedPath(worktreesRoot, canonicalWorkspace)) {
      throw new OmpRequestError("OMP workspace path is invalid");
    }
    const workspaceReadBoundary = Object.freeze({
      readablePaths: Object.freeze([canonicalWorkspace, sourceGitDirectory]),
      writablePaths: Object.freeze([]),
    });
    const workspaceTopLevel = await realpath(
      await runGit(
        ["rev-parse", "--show-toplevel"],
        canonicalWorkspace,
        workspaceReadBoundary,
        repositoryConfigOverrides
      )
    );
    const workspaceHead = await runGit(
      ["rev-parse", "HEAD"],
      canonicalWorkspace,
      workspaceReadBoundary,
      repositoryConfigOverrides
    );
    if (
      workspaceTopLevel !== canonicalWorkspace ||
      workspaceHead !== sourceHead
    ) {
      throw new OmpRequestError("OMP workspace source identity changed");
    }
    const workspaceStatus = await runGit(
      ["status", "--porcelain", "--untracked-files=all"],
      canonicalWorkspace,
      workspaceReadBoundary,
      repositoryConfigOverrides
    );
    if (
      (effectKind === "plan" && workspaceStatus.length > 0) ||
      (effectKind === "verify" &&
        workspaceStatus.length === 0 &&
        recovery === undefined)
    ) {
      throw new OmpRequestError("OMP workspace state is ambiguous");
    }
    return Object.freeze({
      cwd: canonicalWorkspace,
      sourceHead,
      workspaceKey,
      ownerNonce,
      sourceGitDirectory,
      repositoryConfigOverrides,
      clean: workspaceStatus.length === 0,
      release,
      dispose,
      persistOwnership,
    });
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      await releaseWithoutMaskingProcessTermination(release, cleanupError);
    }
    throw error;
  }
};
