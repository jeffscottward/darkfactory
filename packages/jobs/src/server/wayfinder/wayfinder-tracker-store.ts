// What: Atomic, permission-checked local-markdown Wayfinder tracker publication and capture.
// Used by: packages/jobs/src/server/wayfinder/wayfinder.ts.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseWorkflowEffectScopeV1 } from "../../workflow/index.ts";
import {
  captureOmpWayfinderTrackerArtifact,
  type OmpWayfinderTrackerArtifact,
  sanitizeOmpWayfinderTrackerArtifact,
} from "../omp/omp.ts";
import {
  isGroupOrOtherAccessible,
  isGroupOrOtherWritable,
  permissionBits,
} from "../shared/posix-mode.ts";

export const WAYFINDER_TRACKER = "local-markdown" as const;
export const SAFE_WAYFINDER_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const WAYFINDER_STAGING_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const WAYFINDER_TRACKER_DIGEST = /^[0-9a-f]{64}$/u;

export type WayfinderRequestErrorCode =
  | "INVALID_WAYFINDER_REQUEST"
  | "WAYFINDER_FORBIDDEN"
  | "WAYFINDER_UNAVAILABLE";

export class WayfinderRequestError extends Error {
  readonly code: WayfinderRequestErrorCode;

  constructor(code: WayfinderRequestErrorCode, message: string) {
    super(message);
    this.name = "WayfinderRequestError";
    this.code = code;
  }
}

export const trackerPublicationError = (): WayfinderRequestError => {
  return new WayfinderRequestError(
    "WAYFINDER_UNAVAILABLE",
    "Wayfinder tracker publication failed"
  );
};

const isContainedPath = (root: string, candidate: string): boolean => {
  const child = relative(root, candidate);
  return (
    child.length > 0 &&
    child !== ".." &&
    !child.startsWith(`..${sep}`) &&
    !isAbsolute(child)
  );
};

const pathMetadata = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

const requirePrivateDirectory = async (path: string) => {
  const metadata = await lstat(path);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    isGroupOrOtherAccessible(metadata.mode) ||
    (typeof process.getuid === "function" && metadata.uid !== process.getuid())
  ) {
    throw trackerPublicationError();
  }
  return Object.freeze({ dev: metadata.dev, ino: metadata.ino });
};

const fsyncPath = async (path: string): Promise<void> => {
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const removeOwnedDirectory = async (
  path: string,
  ownership: Readonly<{ dev: number; ino: number }> | undefined
): Promise<void> => {
  if (ownership === undefined) return;
  try {
    const metadata = await lstat(path);
    if (
      metadata.isDirectory() &&
      !metadata.isSymbolicLink() &&
      metadata.dev === ownership.dev &&
      metadata.ino === ownership.ino
    ) {
      await rm(path, { recursive: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

const requireOwnedNonWritableDirectory = async (
  path: string
): Promise<void> => {
  const metadata = await lstat(path);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    isGroupOrOtherWritable(metadata.mode) ||
    (typeof process.getuid === "function" && metadata.uid !== process.getuid())
  ) {
    throw trackerPublicationError();
  }
};

const resolveWayfinderRepository = async (
  repositoriesRoot: string,
  repositoryId: string
): Promise<string> => {
  try {
    parseWorkflowEffectScopeV1({ repositoryId, paths: ["."] });
  } catch {
    throw trackerPublicationError();
  }
  if (!isAbsolute(repositoriesRoot) || repositoriesRoot.includes("\0")) {
    throw trackerPublicationError();
  }
  const root = await realpath(repositoriesRoot);
  const repository = await realpath(resolve(root, repositoryId));
  if (!isContainedPath(root, repository)) throw trackerPublicationError();
  await requireOwnedNonWritableDirectory(root);
  await requireOwnedNonWritableDirectory(repository);
  return repository;
};

const createPrivateDirectory = async (path: string): Promise<void> => {
  await mkdir(path, { mode: 0o700 });
  await chmod(path, 0o700);
};

const writePublishedTracker = async (
  staging: string,
  artifact: OmpWayfinderTrackerArtifact
): Promise<void> => {
  if (artifact.entries.some((entry) => entry.path.startsWith("issues/"))) {
    const issues = join(staging, "issues");
    await createPrivateDirectory(issues);
  }
  for (const entry of artifact.entries) {
    const destination = join(staging, ...entry.path.split("/"));
    const handle = await open(destination, "wx", 0o600);
    try {
      await handle.writeFile(entry.content, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  if (artifact.entries.some((entry) => entry.path.startsWith("issues/"))) {
    await fsyncPath(join(staging, "issues"));
  }
  await fsyncPath(staging);
};

const requirePublishedTrackerModes = async (
  trackerDirectory: string,
  artifact: OmpWayfinderTrackerArtifact
): Promise<void> => {
  await requirePrivateDirectory(trackerDirectory);
  if (artifact.entries.some((entry) => entry.path.startsWith("issues/"))) {
    await requirePrivateDirectory(join(trackerDirectory, "issues"));
  }
  for (const entry of artifact.entries) {
    const metadata = await lstat(
      join(trackerDirectory, ...entry.path.split("/"))
    );
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.nlink !== 1 ||
      permissionBits(metadata.mode) !== 0o600 ||
      (typeof process.getuid === "function" &&
        metadata.uid !== process.getuid())
    ) {
      throw trackerPublicationError();
    }
  }
};

type CapturedPublishedTracker = Readonly<{
  artifact: OmpWayfinderTrackerArtifact;
  stagingBasename?: string;
}>;

const capturePublishedTrackerAt = async (
  scratch: string,
  target: string,
  repositoryId: string,
  runId: string
): Promise<CapturedPublishedTracker | null> => {
  const targetMetadata = await pathMetadata(target);
  if (targetMetadata === null) return null;
  if (targetMetadata.isDirectory() && !targetMetadata.isSymbolicLink()) {
    const artifact = await captureOmpWayfinderTrackerArtifact({
      trackerDirectory: target,
      repositoryId,
      runId,
    });
    await requirePublishedTrackerModes(target, artifact);
    return Object.freeze({ artifact });
  }
  if (
    !targetMetadata.isSymbolicLink() ||
    (typeof process.getuid === "function" &&
      targetMetadata.uid !== process.getuid())
  ) {
    throw trackerPublicationError();
  }

  const stagingBasename = await readlink(target);
  const prefix = `.${runId}.publish-`;
  const receipt = stagingBasename.slice(prefix.length);
  const receiptDigest = receipt.slice(0, 64);
  const receiptUuid = receipt.slice(65);
  if (
    isAbsolute(stagingBasename) ||
    /[\\/]/u.test(stagingBasename) ||
    !stagingBasename.startsWith(prefix) ||
    receipt[64] !== "-" ||
    !WAYFINDER_TRACKER_DIGEST.test(receiptDigest) ||
    !WAYFINDER_STAGING_UUID.test(receiptUuid)
  ) {
    throw trackerPublicationError();
  }
  const trackerDirectory = join(scratch, stagingBasename);
  await requirePrivateDirectory(trackerDirectory);
  const resolvedTracker = await realpath(trackerDirectory);
  if (relative(scratch, resolvedTracker) !== stagingBasename) {
    throw trackerPublicationError();
  }
  const artifact = await captureOmpWayfinderTrackerArtifact({
    trackerDirectory: resolvedTracker,
    repositoryId,
    runId,
  });
  await requirePublishedTrackerModes(resolvedTracker, artifact);

  if (artifact.digest !== receiptDigest) throw trackerPublicationError();
  const confirmedMetadata = await lstat(target);
  if (
    !confirmedMetadata.isSymbolicLink() ||
    confirmedMetadata.dev !== targetMetadata.dev ||
    confirmedMetadata.ino !== targetMetadata.ino ||
    (typeof process.getuid === "function" &&
      confirmedMetadata.uid !== process.getuid()) ||
    (await readlink(target)) !== stagingBasename
  ) {
    throw trackerPublicationError();
  }
  return Object.freeze({ artifact, stagingBasename });
};

export const capturePublishedTracker = async (
  repositoriesRoot: string,
  repositoryId: string,
  runId: string
): Promise<OmpWayfinderTrackerArtifact | null> => {
  try {
    const repository = await resolveWayfinderRepository(
      repositoriesRoot,
      repositoryId
    );
    const scratch = join(repository, ".scratch");
    if ((await pathMetadata(scratch)) === null) return null;
    await requirePrivateDirectory(scratch);
    const captured = await capturePublishedTrackerAt(
      scratch,
      join(scratch, runId),
      repositoryId,
      runId
    );
    return captured?.artifact ?? null;
  } catch {
    throw trackerPublicationError();
  }
};

export type WayfinderTrackerPublication = Readonly<{
  artifact: OmpWayfinderTrackerArtifact;
  published: boolean;
  redacted: boolean;
}>;

export const publishLocalWayfinderTrackerArtifact = async (
  input: Readonly<{
    repositoriesRoot: string;
    repositoryId: string;
    runId: string;
    artifact: OmpWayfinderTrackerArtifact;
    redactions?: readonly string[];
  }>
): Promise<WayfinderTrackerPublication> => {
  let stagingOwnership: Readonly<{ dev: number; ino: number }> | undefined;
  let scratch = "";
  let staging = "";
  let scratchVerified = false;
  try {
    const artifact = sanitizeOmpWayfinderTrackerArtifact(
      input.artifact,
      {
        repositoryId: input.repositoryId,
        runId: input.runId,
      },
      input.redactions
    );
    const trackerRedacted = artifact.digest !== input.artifact.digest;
    const repository = await resolveWayfinderRepository(
      input.repositoriesRoot,
      input.repositoryId
    );
    scratch = join(repository, ".scratch");
    const createdScratch = await mkdir(scratch, {
      recursive: true,
      mode: 0o700,
    });
    if (createdScratch !== undefined) await chmod(scratch, 0o700);
    await requirePrivateDirectory(scratch);
    scratchVerified = true;
    const target = join(scratch, input.runId);
    const existing = await capturePublishedTrackerAt(
      scratch,
      target,
      input.repositoryId,
      input.runId
    );
    if (existing !== null) {
      return Object.freeze({
        artifact: existing.artifact,
        published: false,
        redacted: trackerRedacted,
      });
    }

    const stagingBasename = `.${input.runId}.publish-${artifact.digest}-${randomUUID()}`;
    staging = join(scratch, stagingBasename);
    await createPrivateDirectory(staging);
    stagingOwnership = await requirePrivateDirectory(staging);
    await writePublishedTracker(staging, artifact);
    await fsyncPath(scratch);
    try {
      await symlink(stagingBasename, target, "dir");
    } catch (publicationError) {
      try {
        const receiptMetadata = await lstat(target);
        if (
          receiptMetadata.isSymbolicLink() &&
          (await readlink(target)) === stagingBasename
        ) {
          stagingOwnership = undefined;
        }
      } catch {
        // Only a verified self-receipt relinquishes cleanup ownership.
      }
      const winner = await capturePublishedTrackerAt(
        scratch,
        target,
        input.repositoryId,
        input.runId
      );
      if (winner === null) throw publicationError;
      if (winner.stagingBasename === stagingBasename) {
        stagingOwnership = undefined;
        await fsyncPath(scratch);
        return Object.freeze({
          artifact: winner.artifact,
          published: true,
          redacted: trackerRedacted,
        });
      }
      return Object.freeze({
        artifact: winner.artifact,
        published: false,
        redacted: trackerRedacted,
      });
    }

    stagingOwnership = undefined;
    await fsyncPath(scratch);
    const persisted = await capturePublishedTrackerAt(
      scratch,
      target,
      input.repositoryId,
      input.runId
    );
    if (persisted === null || persisted.artifact.digest !== artifact.digest) {
      throw trackerPublicationError();
    }
    return Object.freeze({
      artifact: persisted.artifact,
      published: true,
      redacted: trackerRedacted,
    });
  } catch {
    throw trackerPublicationError();
  } finally {
    const cleanupRequired = stagingOwnership !== undefined;
    await removeOwnedDirectory(staging, stagingOwnership);
    if (cleanupRequired && scratchVerified) await fsyncPath(scratch);
  }
};

export const persistLocalWayfinderTrackerArtifactImpl = async (
  input: Readonly<{
    repositoriesRoot: string;
    repositoryId: string;
    runId: string;
    artifact: OmpWayfinderTrackerArtifact;
  }>
): Promise<void> => {
  const expected = sanitizeOmpWayfinderTrackerArtifact(input.artifact, {
    repositoryId: input.repositoryId,
    runId: input.runId,
  });
  const publication = await publishLocalWayfinderTrackerArtifact({
    ...input,
    artifact: expected,
  });
  if (publication.artifact.digest !== expected.digest) {
    throw trackerPublicationError();
  }
};
