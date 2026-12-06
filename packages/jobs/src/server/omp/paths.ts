import { constants } from "node:fs";
// What: Repository containment, scope-path resolution and bounded Wayfinder skill staging.
// Used by: packages/jobs/src/server/omp/implementation-artifact.ts, omp/sandbox.ts, omp/manifest.ts, omp/worktree.ts, omp/verifier.ts, omp/execute.ts.
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isWorkflowRelativePathV1,
  MAX_WORKFLOW_SCOPE_PATHS,
} from "../../workflow/index.ts";
import { isGroupOrOtherWritable } from "../shared/posix-mode.ts";
import { required } from "../shared/required.ts";
import {
  MAX_OMP_SKILL_BUNDLE_BYTES,
  MAX_OMP_SKILL_BUNDLE_ENTRIES,
  OMP_WAYFINDER_SKILLS,
  OmpRequestError,
  SENSITIVE_REPOSITORY_PATHS,
  SENSITIVE_SCOPE_SEGMENTS,
} from "./constants-and-types.ts";

export const isContainedPath = (root: string, candidate: string): boolean => {
  const child = relative(root, candidate);
  return (
    child.length > 0 &&
    child !== ".." &&
    !child.startsWith(`..${sep}`) &&
    !isAbsolute(child)
  );
};

export const resolveExecutionCwd = async (
  repositoriesRoot: string,
  cwd: string
): Promise<string> => {
  if (!isWorkflowRelativePathV1(cwd) || cwd === ".") {
    throw new OmpRequestError("OMP cwd is invalid");
  }
  try {
    const canonicalRoot = await realpath(repositoriesRoot);
    const rootStat = await stat(canonicalRoot);
    if (!rootStat.isDirectory()) {
      throw new OmpRequestError("OMP repositories root is invalid");
    }
    const candidate = await realpath(resolve(canonicalRoot, cwd));
    const candidateStat = await stat(candidate);
    if (
      !(
        candidateStat.isDirectory() && isContainedPath(canonicalRoot, candidate)
      )
    ) {
      throw new OmpRequestError("OMP cwd is invalid");
    }
    return candidate;
  } catch (error) {
    if (error instanceof OmpRequestError) throw error;
    throw new OmpRequestError("OMP cwd is invalid");
  }
};
const isSameOrContainedPath = (root: string, candidate: string): boolean => {
  return candidate === root || isContainedPath(root, candidate);
};

const isSensitiveScopePath = (cwd: string, candidate: string): boolean => {
  const firstSegment = required(
    relative(cwd, candidate).split(sep, 1)[0],
    "scope path segment"
  ).toLowerCase();
  return (
    SENSITIVE_SCOPE_SEGMENTS.has(firstSegment) ||
    firstSegment === ".env" ||
    firstSegment.startsWith(".env.") ||
    SENSITIVE_REPOSITORY_PATHS.some((path) => {
      return path.toLowerCase() === firstSegment;
    })
  );
};

const resolveScopePath = async (
  cwd: string,
  scopePath: string
): Promise<string> => {
  if (!isWorkflowRelativePathV1(scopePath)) {
    throw new OmpRequestError("OMP scope path is invalid");
  }
  const firstSegment = required(
    scopePath.split("/", 1)[0],
    "scope path segment"
  ).toLowerCase();
  if (
    scopePath === "." ||
    SENSITIVE_SCOPE_SEGMENTS.has(firstSegment) ||
    firstSegment === ".env" ||
    firstSegment.startsWith(".env.")
  ) {
    throw new OmpRequestError("OMP scope path is sensitive");
  }
  const candidate = resolve(cwd, scopePath);

  let existing = candidate;
  while (true) {
    try {
      const canonicalParent = await realpath(existing);
      const canonical = resolve(canonicalParent, relative(existing, candidate));
      if (canonical === cwd || isSensitiveScopePath(cwd, canonical)) {
        throw new OmpRequestError("OMP scope path is sensitive");
      }
      if (!isContainedPath(cwd, canonical)) {
        throw new OmpRequestError("OMP scope path escapes the repository");
      }
      return canonical;
    } catch (error) {
      if (error instanceof OmpRequestError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new OmpRequestError("OMP scope path is invalid");
      }
      const parent = dirname(existing);
      existing = parent;
    }
  }
};

export const resolveScopePaths = async (
  cwd: string,
  scopePaths: readonly string[]
): Promise<readonly string[]> => {
  if (scopePaths.length === 0 || scopePaths.length > MAX_WORKFLOW_SCOPE_PATHS) {
    throw new OmpRequestError("OMP scope path count is invalid");
  }
  const canonical = [
    ...new Set(
      await Promise.all(
        scopePaths.map((scopePath) => resolveScopePath(cwd, scopePath))
      )
    ),
  ].sort();
  const collapsed: string[] = [];
  for (const scopePath of canonical) {
    if (!collapsed.some((parent) => isSameOrContainedPath(parent, scopePath))) {
      collapsed.push(scopePath);
    }
  }
  return Object.freeze(collapsed);
};

interface OmpSkillBundleBudget {
  entries: number;
  bytes: number;
}

const copyOmpSkillEntry = async (
  source: string,
  destination: string,
  budget: OmpSkillBundleBudget,
  depth: number
): Promise<void> => {
  if (depth > 16) {
    throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
  }
  const metadata = await lstat(source);
  if (metadata.isSymbolicLink() || isGroupOrOtherWritable(metadata.mode)) {
    throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
  }
  budget.entries += 1;
  if (budget.entries > MAX_OMP_SKILL_BUNDLE_ENTRIES) {
    throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
  }
  if (metadata.isDirectory()) {
    await mkdir(destination, { mode: 0o700 });
    const names = (await readdir(source)).sort();
    for (const name of names) {
      if (
        name.length === 0 ||
        name === "." ||
        name === ".." ||
        /[\u0000-\u001F\u007F/\\]/u.test(name)
      ) {
        throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
      }
      await copyOmpSkillEntry(
        join(source, name),
        join(destination, name),
        budget,
        depth + 1
      );
    }
    return;
  }
  if (!metadata.isFile()) {
    throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
  }
  budget.bytes += metadata.size;
  if (budget.bytes > MAX_OMP_SKILL_BUNDLE_BYTES) {
    throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
  }
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  await chmod(destination, 0o600);
};

export const stageWayfinderSkills = async (
  skillsRoot: string,
  sessionDirectory: string
): Promise<void> => {
  try {
    const destinationRoot = join(sessionDirectory, ".agents", "skills");
    await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
    const budget: OmpSkillBundleBudget = { entries: 0, bytes: 0 };
    for (const skillName of OMP_WAYFINDER_SKILLS) {
      const source = join(skillsRoot, skillName);
      const skillManifest = await lstat(join(source, "SKILL.md"));
      if (!skillManifest.isFile() || skillManifest.isSymbolicLink()) {
        throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
      }
      await copyOmpSkillEntry(
        source,
        join(destinationRoot, skillName),
        budget,
        0
      );
    }
  } catch {
    throw new OmpRequestError("OMP Wayfinder skill bundle is unavailable");
  }
};
