// What: Bounded workspace file digest manifests and implementation baseline snapshots.
// Used by: packages/jobs/src/server/omp/implementation-artifact.ts, omp/worktree.ts, omp/execute.ts.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, relative } from "node:path";
import {
  MAX_OMP_CHANGED_PATH_BYTES,
  MAX_OMP_MANIFEST_BYTES,
  MAX_OMP_MANIFEST_ENTRIES,
  type OmpManifest,
  OmpRequestError,
  type OmpWorktree,
  pathExists,
} from "./constants-and-types.ts";

interface OmpManifestBudget {
  entries: number;
  bytes: number;
}

const addManifestEntry = (
  manifest: Map<string, string>,
  path: string,
  digest: string,
  budget: OmpManifestBudget
): void => {
  budget.entries += 1;
  if (budget.entries > MAX_OMP_MANIFEST_ENTRIES) {
    throw new OmpRequestError("OMP implementation scope has too many entries");
  }
  manifest.set(path, digest);
};

const fileDigest = async (
  path: string,
  size: number,
  budget: OmpManifestBudget
): Promise<string> => {
  budget.bytes += size;
  if (budget.bytes > MAX_OMP_MANIFEST_BYTES) {
    throw new OmpRequestError("OMP implementation scope is too large");
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return `f:${hash.digest("hex")}`;
};

const walkManifest = async (
  cwd: string,
  path: string,
  manifest: Map<string, string>,
  budget: OmpManifestBudget
): Promise<void> => {
  const repositoryPath = relative(cwd, path);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  if (metadata.isSymbolicLink()) {
    const target = await readlink(path);
    addManifestEntry(
      manifest,
      repositoryPath,
      `l:${createHash("sha256").update(target).digest("hex")}`,
      budget
    );
    return;
  }
  if (metadata.isDirectory()) {
    addManifestEntry(manifest, repositoryPath, "d", budget);
    const names = (await readdir(path)).sort();
    for (const name of names) {
      await walkManifest(cwd, join(path, name), manifest, budget);
    }
    return;
  }
  if (metadata.isFile()) {
    addManifestEntry(
      manifest,
      repositoryPath,
      await fileDigest(path, metadata.size, budget),
      budget
    );
    return;
  }
  addManifestEntry(
    manifest,
    repositoryPath,
    `o:${metadata.mode}:${metadata.size}`,
    budget
  );
};

export const manifestFor = async (
  cwd: string,
  scopePaths: readonly string[]
): Promise<OmpManifest> => {
  const manifest = new Map<string, string>();
  const budget: OmpManifestBudget = { entries: 0, bytes: 0 };
  for (const scopePath of scopePaths) {
    await walkManifest(cwd, scopePath, manifest, budget);
  }
  return manifest;
};

export const implementationBaselineFor = async (
  worktree: OmpWorktree,
  scopePaths: readonly string[]
): Promise<OmpManifest> => {
  const relativeScopePaths = scopePaths.map((path) => {
    return relative(worktree.cwd, path);
  });
  const scopeKey = createHash("sha256")
    .update(JSON.stringify(relativeScopePaths))
    .digest("hex");
  const baselinePath = `${worktree.cwd}.baseline-${scopeKey}.json`;
  if (await pathExists(baselinePath)) {
    try {
      const value = JSON.parse(await readFile(baselinePath, "utf8")) as {
        sourceHead?: unknown;
        scopePaths?: unknown;
        entries?: unknown;
      };
      if (
        value.sourceHead !== worktree.sourceHead ||
        JSON.stringify(value.scopePaths) !==
          JSON.stringify(relativeScopePaths) ||
        !Array.isArray(value.entries) ||
        value.entries.length > MAX_OMP_MANIFEST_ENTRIES ||
        !value.entries.every((entry) => {
          return (
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "string"
          );
        })
      ) {
        throw new OmpRequestError("OMP implementation baseline is invalid");
      }
      return new Map(value.entries as [string, string][]);
    } catch {
      throw new OmpRequestError("OMP implementation baseline is invalid");
    }
  }

  if (!worktree.clean) {
    throw new OmpRequestError("OMP dirty workspace has no clean baseline");
  }
  const baseline = await manifestFor(worktree.cwd, scopePaths);
  const serialized = JSON.stringify({
    sourceHead: worktree.sourceHead,
    scopePaths: relativeScopePaths,
    entries: [...baseline.entries()],
  });
  if (Buffer.byteLength(serialized) > MAX_OMP_CHANGED_PATH_BYTES * 32) {
    throw new OmpRequestError("OMP implementation baseline is too large");
  }
  const temporaryPath = `${baselinePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, serialized, { mode: 0o600, flag: "wx" });
    await rename(temporaryPath, baselinePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return baseline;
};
