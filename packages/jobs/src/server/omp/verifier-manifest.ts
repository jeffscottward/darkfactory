// What: Verifier control-file detection and cryptographic manifest comparison.
// Used by: packages/jobs/src/server/omp/omp.ts, omp/verifier.ts, omp/execute.ts.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { required } from "../shared/required.ts";
import {
  OmpConfigurationError,
  VERIFIER_MANIFEST_MAX_BYTES,
  VERIFIER_MANIFEST_MAX_ENTRIES,
  VERIFIER_MANIFEST_SKIPPED_DIRECTORIES,
  VERIFIER_ROOT_CONTROL_FILES,
} from "./constants-and-types.ts";
import { isContainedPath } from "./paths.ts";

export const isVerifierControlPath = (path: string): boolean => {
  const segments = path.split("/");
  const name = required(segments.at(-1), "path segment").toLowerCase();
  return (
    segments.includes("scripts") ||
    VERIFIER_ROOT_CONTROL_FILES.has(path) ||
    name === "package.json" ||
    name.includes("config") ||
    name.includes("schema") ||
    name.startsWith("playwright") ||
    name.startsWith("vite") ||
    name.startsWith("vitest")
  );
};

export type TrustedVerifierManifest = Readonly<{
  absolutePath: string;
  digest: string;
  entries: readonly Readonly<{ path: string; digest: string }>[];
}>;

const verifierControlDigest = async (
  path: string,
  size: number,
  budget: { entries: number; bytes: number }
): Promise<string> => {
  budget.entries += 1;
  budget.bytes += size;
  if (
    budget.entries > VERIFIER_MANIFEST_MAX_ENTRIES ||
    budget.bytes > VERIFIER_MANIFEST_MAX_BYTES
  ) {
    throw new OmpConfigurationError(
      "OMP verifier control manifest is oversized"
    );
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
};

const collectTrustedVerifierControls = async (
  sourceCwd: string,
  directory: string,
  entries: Readonly<{ path: string; digest: string }>[],
  budget: { entries: number; bytes: number }
): Promise<void> => {
  for (const name of (await readdir(directory)).sort()) {
    if (VERIFIER_MANIFEST_SKIPPED_DIRECTORIES.has(name)) continue;
    const absolutePath = join(directory, name);
    const repositoryPath = relative(sourceCwd, absolutePath);
    const metadata = await lstat(absolutePath);
    if (metadata.isDirectory()) {
      await collectTrustedVerifierControls(
        sourceCwd,
        absolutePath,
        entries,
        budget
      );
    } else if (isVerifierControlPath(repositoryPath)) {
      const digest = metadata.isSymbolicLink()
        ? `link:${createHash("sha256")
            .update(await readlink(absolutePath))
            .digest("hex")}`
        : metadata.isFile()
          ? `file:${await verifierControlDigest(
              absolutePath,
              metadata.size,
              budget
            )}`
          : (() => {
              throw new OmpConfigurationError(
                "OMP verifier control manifest contains unsupported data"
              );
            })();
      entries.push(Object.freeze({ path: repositoryPath, digest }));
    }
  }
};

export const trustedVerifierManifestFor = async (
  sourceCwd: string
): Promise<TrustedVerifierManifest> => {
  const absolutePath = await realpath(join(sourceCwd, "package.json"));
  if (!isContainedPath(sourceCwd, absolutePath)) {
    throw new OmpConfigurationError("OMP verifier manifest is outside source");
  }
  const entries: Readonly<{ path: string; digest: string }>[] = [];
  await collectTrustedVerifierControls(sourceCwd, sourceCwd, entries, {
    entries: 0,
    bytes: 0,
  });
  const frozenEntries = Object.freeze(entries);
  return Object.freeze({
    absolutePath,
    digest: createHash("sha256")
      .update(JSON.stringify(frozenEntries))
      .digest("hex"),
    entries: frozenEntries,
  });
};

export const matchesTrustedVerifierManifest = async (
  cwd: string,
  manifest: TrustedVerifierManifest
): Promise<boolean> => {
  const current: Readonly<{ path: string; digest: string }>[] = [];
  try {
    await collectTrustedVerifierControls(cwd, cwd, current, {
      entries: 0,
      bytes: 0,
    });
  } catch {
    return false;
  }
  return JSON.stringify(current) === JSON.stringify(manifest.entries);
};
