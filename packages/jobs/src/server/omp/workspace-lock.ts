// What: Workspace lock acquisition and ownership marker persistence/verification for OMP worktrees.
// Used by: packages/jobs/src/server/omp/worktree.ts, omp/verifier.ts, omp/retained-cleanup.ts.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  artifactError,
  HASH_PATTERN,
  type OmpImplementationArtifact,
  OmpRequestError,
  OmpWorkspaceBusyError,
  OWNER_NONCE_PATTERN,
  SOURCE_HEAD_PATTERN,
  type WorkspaceLock,
} from "./constants-and-types.ts";

type WorkspaceLockOwner = Readonly<{
  nonce: string;
  pid: number;
  createdAt: number;
}>;

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const acquireWorkspaceLock = async (
  lockDirectory: string,
  recoveryOwnerNonce?: string
): Promise<WorkspaceLock> => {
  const ownerPath = join(lockDirectory, "owner.json");
  const createLock = async (): Promise<WorkspaceLockOwner> => {
    await mkdir(lockDirectory, { mode: 0o700 });
    const owner = Object.freeze({
      nonce: recoveryOwnerNonce ?? randomUUID(),
      pid: process.pid,
      createdAt: Date.now(),
    });
    try {
      await writeFile(ownerPath, JSON.stringify(owner), { mode: 0o600 });
      return owner;
    } catch (error) {
      await rm(lockDirectory, { recursive: true, force: true });
      throw error;
    }
  };

  let owner: WorkspaceLockOwner;
  try {
    owner = await createLock();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let existing: WorkspaceLockOwner;
    try {
      existing = JSON.parse(
        await readFile(ownerPath, "utf8")
      ) as WorkspaceLockOwner;
    } catch {
      throw new OmpRequestError(
        "OMP workspace requires operator cleanup (owner metadata unavailable)"
      );
    }
    if (
      recoveryOwnerNonce === undefined ||
      existing.nonce !== recoveryOwnerNonce ||
      !Number.isSafeInteger(existing.pid) ||
      existing.pid <= 0 ||
      !Number.isSafeInteger(existing.createdAt) ||
      existing.createdAt < 0
    ) {
      throw new OmpRequestError(
        "OMP workspace requires operator cleanup (owner identity changed)"
      );
    }
    if (processIsAlive(existing.pid)) {
      throw new OmpWorkspaceBusyError();
    }
    await rm(lockDirectory, { recursive: true, force: true });
    owner = await createLock();
  }

  let released = false;
  const owns = async (): Promise<boolean> => {
    try {
      const current = JSON.parse(
        await readFile(ownerPath, "utf8")
      ) as WorkspaceLockOwner;
      return current.nonce === owner.nonce;
    } catch {
      return false;
    }
  };
  const release = async (): Promise<void> => {
    if (released) return;
    if (!(await owns())) return;
    released = true;
    await rm(lockDirectory, { recursive: true, force: true });
  };
  return Object.freeze({ nonce: owner.nonce, owns, release });
};

type WorkspaceOwnershipMarker = Readonly<{
  identity: "darkfactory-omp-workspace-v1";
  sourceCwdDigest: string;
  sourceHead: string;
  workspaceKey: string;
  ownerNonce: string;
  artifactDigest: string;
  changeHash: string;
}>;

export const ownershipMarkerPathFor = (workspaceCwd: string): string => {
  return `${workspaceCwd}.owner.json`;
};

const ownershipMarkerFor = (
  sourceCwd: string,
  artifact: OmpImplementationArtifact
): WorkspaceOwnershipMarker =>
  Object.freeze({
    identity: "darkfactory-omp-workspace-v1",
    sourceCwdDigest: createHash("sha256").update(sourceCwd).digest("hex"),
    sourceHead: artifact.sourceHead,
    workspaceKey: artifact.workspaceKey,
    ownerNonce: artifact.ownerNonce,
    artifactDigest: artifact.digest,
    changeHash: artifact.changeHash,
  });

export const readOwnershipMarker = async (
  workspaceCwd: string
): Promise<WorkspaceOwnershipMarker | null> => {
  try {
    const content = await readFile(
      ownershipMarkerPathFor(workspaceCwd),
      "utf8"
    );
    const marker = JSON.parse(content) as WorkspaceOwnershipMarker;
    if (
      JSON.stringify(marker) !== content ||
      marker.identity !== "darkfactory-omp-workspace-v1" ||
      !HASH_PATTERN.test(marker.sourceCwdDigest) ||
      !SOURCE_HEAD_PATTERN.test(marker.sourceHead) ||
      !HASH_PATTERN.test(marker.workspaceKey) ||
      !OWNER_NONCE_PATTERN.test(marker.ownerNonce) ||
      !HASH_PATTERN.test(marker.artifactDigest) ||
      !HASH_PATTERN.test(marker.changeHash)
    ) {
      artifactError();
    }
    return marker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return artifactError();
  }
};

export const requireOwnershipMarker = async (
  sourceCwd: string,
  workspaceCwd: string,
  artifact: OmpImplementationArtifact
): Promise<void> => {
  const marker = await readOwnershipMarker(workspaceCwd);
  if (
    marker === null ||
    JSON.stringify(marker) !==
      JSON.stringify(ownershipMarkerFor(sourceCwd, artifact))
  ) {
    throw new OmpRequestError("OMP workspace ownership identity changed");
  }
};

export const persistOwnershipMarker = async (
  sourceCwd: string,
  workspaceCwd: string,
  artifact: OmpImplementationArtifact
): Promise<void> => {
  const path = ownershipMarkerPathFor(workspaceCwd);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporaryPath,
      JSON.stringify(ownershipMarkerFor(sourceCwd, artifact)),
      { mode: 0o600, flag: "wx" }
    );
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
};

export const requireCleanupActive = (
  signal?: AbortSignal,
  deadlineAtMs?: number
): void => {
  if (
    signal?.aborted ||
    (deadlineAtMs !== undefined && deadlineAtMs <= Date.now())
  ) {
    throw new OmpRequestError("OMP workspace cleanup aborted");
  }
};
