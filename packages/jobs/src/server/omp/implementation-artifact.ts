// What: Implementation artifact decoding, scoped diff capture, and replay into verifier workspaces.
// Used by: packages/jobs/src/server/omp/omp.ts, omp/verifier.ts, omp/execute.ts.
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, posix } from "node:path";
import { isWorkflowRelativePathV1 } from "../../workflow/index.ts";
import { hasOwnerExecuteBit } from "../shared/posix-mode.ts";
import {
  artifactError,
  type DecodedOmpImplementationArtifact,
  HASH_PATTERN,
  hasDependencyPathSegment,
  type OmpManifest,
  type OmpWorktree,
  OWNER_NONCE_PATTERN,
  SOURCE_HEAD_PATTERN,
  MAX_OMP_CHANGED_PATH_BYTES,
  MAX_OMP_CHANGED_PATHS,
  MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES,
  OMP_IMPLEMENTATION_ARTIFACT_IDENTITY,
  type OmpImplementationArtifact,
  type OmpImplementationArtifactEntry,
  OmpRequestError,
  type OmpScopedChange,
} from "./constants-and-types.ts";

const validateOmpImplementationArtifactEntries = (
  rawEntries: unknown
): readonly OmpImplementationArtifactEntry[] => {
  if (
    !Array.isArray(rawEntries) ||
    rawEntries.length === 0 ||
    rawEntries.length > MAX_OMP_CHANGED_PATHS
  ) {
    artifactError();
  }
  const entries: OmpImplementationArtifactEntry[] = [];
  const paths = new Set<string>();
  for (const rawEntry of rawEntries as readonly unknown[]) {
    if (
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      artifactError();
    }
    const entry = rawEntry as Readonly<Record<string, unknown>>;
    const pathValue = entry["path"];
    const kindValue = entry["kind"];
    if (
      typeof pathValue !== "string" ||
      pathValue === "." ||
      !isWorkflowRelativePathV1(pathValue) ||
      paths.has(pathValue) ||
      hasDependencyPathSegment(pathValue) ||
      (kindValue !== "directory" &&
        kindValue !== "deleted" &&
        kindValue !== "symlink" &&
        kindValue !== "file")
    ) {
      artifactError();
    }
    const path = pathValue as string;
    const kind = kindValue as OmpImplementationArtifactEntry["kind"];
    paths.add(path);
    if (kind === "directory" || kind === "deleted") {
      if (Object.keys(entry).join(",") !== "path,kind") artifactError();
      entries.push(Object.freeze({ path, kind }));
    } else if (kind === "symlink") {
      const targetValue = entry["target"];
      if (
        Object.keys(entry).join(",") !== "path,kind,target" ||
        typeof targetValue !== "string" ||
        Buffer.byteLength(targetValue) === 0 ||
        Buffer.byteLength(targetValue) > 4096 ||
        targetValue.includes("\0") ||
        posix.isAbsolute(targetValue)
      ) {
        artifactError();
      }
      const target = targetValue as string;
      const resolvedTarget = posix.normalize(
        posix.join(posix.dirname(path), target)
      );
      if (
        resolvedTarget === ".." ||
        resolvedTarget.startsWith("../") ||
        posix.isAbsolute(resolvedTarget)
      ) {
        artifactError();
      }
      entries.push(Object.freeze({ path, kind, target }));
    } else {
      const modeValue = entry["mode"];
      const contentBase64Value = entry["contentBase64"];
      if (
        Object.keys(entry).join(",") !== "path,kind,mode,contentBase64" ||
        typeof modeValue !== "number" ||
        !Number.isSafeInteger(modeValue) ||
        modeValue < 0 ||
        modeValue > 0o777 ||
        typeof contentBase64Value !== "string" ||
        Buffer.from(contentBase64Value, "base64").toString("base64") !==
          contentBase64Value
      ) {
        artifactError();
      }
      const mode = modeValue as number;
      const contentBase64 = contentBase64Value as string;
      entries.push(
        Object.freeze({
          path,
          kind: "file",
          mode,
          contentBase64,
        })
      );
    }
  }
  for (const entry of entries) {
    const segments = entry.path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const parent = segments.slice(0, index).join("/");
      const parentEntry = entries.find(
        (candidate) => candidate.path === parent
      );
      if (parentEntry?.kind === "file" || parentEntry?.kind === "symlink") {
        artifactError();
      }
    }
  }
  return Object.freeze(entries);
};

export const decodeOmpImplementationArtifact = (
  artifact: OmpImplementationArtifact,
  expectedChangeHash: string
): DecodedOmpImplementationArtifact => {
  if (
    artifact.identity !== OMP_IMPLEMENTATION_ARTIFACT_IDENTITY ||
    !Number.isSafeInteger(artifact.bytes) ||
    artifact.bytes <= 0 ||
    artifact.bytes > MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES ||
    Buffer.byteLength(artifact.content) !== artifact.bytes ||
    !HASH_PATTERN.test(artifact.digest) ||
    createHash("sha256").update(artifact.content).digest("hex") !==
      artifact.digest ||
    !SOURCE_HEAD_PATTERN.test(artifact.sourceHead) ||
    !HASH_PATTERN.test(artifact.workspaceKey) ||
    !OWNER_NONCE_PATTERN.test(artifact.ownerNonce) ||
    !HASH_PATTERN.test(artifact.changeHash) ||
    artifact.changeHash !== expectedChangeHash
  ) {
    artifactError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(artifact.content);
  } catch {
    artifactError();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    JSON.stringify(parsed) !== artifact.content
  ) {
    artifactError();
  }
  const value = parsed as Readonly<Record<string, unknown>>;
  const rawEntries = value["entries"];
  if (
    Object.keys(value).join(",") !==
      "version,sourceHead,workspaceKey,ownerNonce,changeHash,entries" ||
    value["version"] !== 1 ||
    value["sourceHead"] !== artifact.sourceHead ||
    value["workspaceKey"] !== artifact.workspaceKey ||
    value["ownerNonce"] !== artifact.ownerNonce ||
    value["changeHash"] !== artifact.changeHash
  ) {
    artifactError();
  }
  const entries = validateOmpImplementationArtifactEntries(rawEntries);
  const entryPaths = entries.map((entry) => entry.path);
  const sortedPaths = [...entryPaths].sort();
  if (JSON.stringify(sortedPaths) !== JSON.stringify(entryPaths)) {
    artifactError();
  }
  return Object.freeze({
    sourceHead: artifact.sourceHead,
    workspaceKey: artifact.workspaceKey,
    ownerNonce: artifact.ownerNonce,
    changeHash: artifact.changeHash,
    entries: Object.freeze(entries),
  });
};

const requireSafeArtifactParent = async (
  root: string,
  relativePath: string
): Promise<void> => {
  const parts = relativePath.split("/").slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      const metadata = await lstat(current);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        artifactError();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
};

const requireSafeSymlinkTarget = async (
  root: string,
  path: string,
  target: string
): Promise<void> => {
  const normalized = posix.normalize(posix.join(posix.dirname(path), target));
  let current = root;
  for (const part of normalized.split("/")) {
    if (part === ".") continue;
    current = join(current, part);
    try {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink()) artifactError();
      if (!metadata.isDirectory() && current !== join(root, normalized)) {
        artifactError();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
};

export const applyOmpImplementationArtifact = async (
  root: string,
  artifact: DecodedOmpImplementationArtifact
): Promise<void> => {
  const entries = validateOmpImplementationArtifactEntries(artifact.entries);
  const canonicalRoot = await realpath(root);
  if (canonicalRoot !== root || !(await lstat(root)).isDirectory()) {
    artifactError();
  }
  const deletions = entries
    .filter((entry) => entry.kind === "deleted")
    .sort(
      (left, right) =>
        right.path.split("/").length - left.path.split("/").length
    );
  const directories = entries
    .filter((entry) => entry.kind === "directory")
    .sort(
      (left, right) =>
        left.path.split("/").length - right.path.split("/").length
    );
  const leaves = entries.filter((entry) => {
    return entry.kind === "file" || entry.kind === "symlink";
  });
  for (const entry of [...deletions, ...directories, ...leaves]) {
    await requireSafeArtifactParent(root, entry.path);
    const destination = join(root, entry.path);
    if (entry.kind === "deleted") {
      await rm(destination, { recursive: true, force: true });
    } else if (entry.kind === "directory") {
      try {
        const metadata = await lstat(destination);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
          await rm(destination, { recursive: true, force: true });
          await mkdir(destination, { mode: 0o700 });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(destination, { mode: 0o700 });
      }
    } else {
      await rm(destination, { recursive: true, force: true });
      if (entry.kind === "symlink") {
        await requireSafeSymlinkTarget(root, entry.path, entry.target);
        await symlink(entry.target, destination);
      } else {
        await writeFile(
          destination,
          Buffer.from(entry.contentBase64, "base64"),
          { mode: entry.mode, flag: "wx" }
        );
        await chmod(destination, entry.mode);
      }
    }
  }
};

export const scopedChangeFor = (
  before: OmpManifest,
  after: OmpManifest
): OmpScopedChange => {
  const changedPaths = [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
  if (
    changedPaths.length > MAX_OMP_CHANGED_PATHS ||
    !changedPaths.every(isWorkflowRelativePathV1) ||
    changedPaths.some(hasDependencyPathSegment) ||
    Buffer.byteLength(JSON.stringify(changedPaths)) > MAX_OMP_CHANGED_PATH_BYTES
  ) {
    throw new OmpRequestError(
      "OMP implementation changed path evidence is too large"
    );
  }
  const changeHash = createHash("sha256")
    .update(
      JSON.stringify(
        changedPaths.map((path) => [
          path,
          before.get(path) ?? null,
          after.get(path) ?? null,
        ])
      )
    )
    .digest("hex");
  return Object.freeze({
    changeHash,
    changedPaths: Object.freeze(changedPaths),
  });
};
export const implementationArtifactFor = async (
  worktree: Readonly<
    Pick<OmpWorktree, "cwd" | "sourceHead" | "workspaceKey" | "ownerNonce">
  >,
  changedPaths: readonly string[],
  changeHash: string
): Promise<OmpImplementationArtifact> => {
  const cwd = worktree.cwd;
  const entries: Readonly<Record<string, string | number>>[] = [];
  for (const path of changedPaths) {
    const absolutePath = join(cwd, path);
    try {
      const metadata = await lstat(absolutePath);
      if (metadata.isDirectory()) {
        entries.push(Object.freeze({ path, kind: "directory" }));
      } else if (metadata.isSymbolicLink()) {
        entries.push(
          Object.freeze({
            path,
            kind: "symlink",
            target: await readlink(absolutePath),
          })
        );
      } else if (metadata.isFile()) {
        if (metadata.size > MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES) {
          throw new OmpRequestError("OMP implementation artifact is too large");
        }
        entries.push(
          Object.freeze({
            path,
            kind: "file",
            // Modes as git records them (0644, or 0755 when executable), so an
            // artifact does not depend on the host umask and the verifier's
            // uid 65532 can read every changed file.
            mode: hasOwnerExecuteBit(metadata.mode) ? 0o755 : 0o644,
            contentBase64: (await readFile(absolutePath)).toString("base64"),
          })
        );
      } else {
        throw new OmpRequestError(
          "OMP implementation artifact entry is unsupported"
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        entries.push(Object.freeze({ path, kind: "deleted" }));
      } else {
        throw error;
      }
    }
    if (
      Buffer.byteLength(
        JSON.stringify({
          version: 1,
          sourceHead: worktree.sourceHead,
          workspaceKey: worktree.workspaceKey,
          ownerNonce: worktree.ownerNonce,
          changeHash,
          entries,
        })
      ) > MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES
    ) {
      throw new OmpRequestError("OMP implementation artifact is too large");
    }
  }

  const content = JSON.stringify({
    version: 1,
    sourceHead: worktree.sourceHead,
    workspaceKey: worktree.workspaceKey,
    ownerNonce: worktree.ownerNonce,
    changeHash,
    entries,
  });
  const bytes = Buffer.byteLength(content);
  const artifact = Object.freeze({
    identity: OMP_IMPLEMENTATION_ARTIFACT_IDENTITY,
    bytes,
    digest: createHash("sha256").update(content).digest("hex"),
    content,
    sourceHead: worktree.sourceHead,
    workspaceKey: worktree.workspaceKey,
    ownerNonce: worktree.ownerNonce,
    changeHash,
  });
  decodeOmpImplementationArtifact(artifact, changeHash);
  return artifact;
};
