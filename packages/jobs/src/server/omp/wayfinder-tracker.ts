// What: Strict validation and secure capture of bounded Wayfinder tracker artifacts.
// Used by: packages/jobs/src/server/omp/omp.ts, omp/redaction.ts, omp/execute.ts.
import { createHash } from "node:crypto";
import { lstat, type open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isWorkflowRelativePathV1 } from "../../workflow/index.ts";
import {
  isGroupOrOtherWritable,
  isGroupOrOtherWritableOrAnyExec,
} from "../shared/posix-mode.ts";
import {
  MAX_OMP_WAYFINDER_ISSUE_BYTES,
  MAX_OMP_WAYFINDER_ISSUES,
  MAX_OMP_WAYFINDER_MAP_BYTES,
  MAX_OMP_WAYFINDER_TRACKER_BYTES,
  OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY,
  OmpRequestError,
  type OmpWayfinderTrackerArtifact,
  type OmpWayfinderTrackerEntry,
  SAFE_WAYFINDER_ISSUE_PATH,
  SAFE_WAYFINDER_RUN_ID,
  UNSUPPORTED_WAYFINDER_CONTENT,
} from "./constants-and-types.ts";
import { effectiveOmpRedactions, redactOmpOutput } from "./redaction.ts";

export type OpenReadOnlyNoFollow = (path: string) => ReturnType<typeof open>;

const wayfinderArtifactError: () => never = () => {
  throw new OmpRequestError("OMP Wayfinder tracker artifact is invalid");
};

const requireWayfinderBinding = (
  repositoryId: unknown,
  runId: unknown
): void => {
  if (
    typeof repositoryId !== "string" ||
    !isWorkflowRelativePathV1(repositoryId) ||
    repositoryId === "." ||
    typeof runId !== "string" ||
    !SAFE_WAYFINDER_RUN_ID.test(runId)
  ) {
    wayfinderArtifactError();
  }
};

const wayfinderEntryDigestFor = (content: string): string => {
  return createHash("sha256").update(content, "utf8").digest("hex");
};

const wayfinderArtifactDigestFor = (
  repositoryId: string,
  runId: string,
  entries: readonly OmpWayfinderTrackerEntry[]
): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        identity: OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY,
        repositoryId,
        runId,
        entries: entries.map((entry) => ({
          path: entry.path,
          bytes: entry.bytes,
          digest: entry.digest,
        })),
      })
    )
    .digest("hex");

const validateWayfinderContent = (
  path: string,
  content: unknown
): Readonly<{ bytes: number; content: string; digest: string }> => {
  if (typeof content !== "string") {
    wayfinderArtifactError();
  }
  const validatedContent = content as string;
  if (UNSUPPORTED_WAYFINDER_CONTENT.test(validatedContent)) {
    wayfinderArtifactError();
  }
  const bytes = Buffer.byteLength(validatedContent);
  const maximum =
    path === "map.md"
      ? MAX_OMP_WAYFINDER_MAP_BYTES
      : MAX_OMP_WAYFINDER_ISSUE_BYTES;
  if (bytes <= 0 || bytes > maximum) {
    wayfinderArtifactError();
  }
  return Object.freeze({
    bytes,
    content: validatedContent,
    digest: wayfinderEntryDigestFor(validatedContent),
  });
};

export const validateOmpWayfinderTrackerArtifact = (
  artifact: unknown,
  expected: Readonly<{ repositoryId: string; runId: string }>
): OmpWayfinderTrackerArtifact => {
  requireWayfinderBinding(expected.repositoryId, expected.runId);
  if (
    typeof artifact !== "object" ||
    artifact === null ||
    Array.isArray(artifact)
  ) {
    wayfinderArtifactError();
  }
  const record = artifact as Readonly<Record<string, unknown>>;
  if (
    record["identity"] !== OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY ||
    record["repositoryId"] !== expected.repositoryId ||
    record["runId"] !== expected.runId ||
    !Array.isArray(record["entries"])
  ) {
    wayfinderArtifactError();
  }
  const rawEntries = record["entries"] as readonly unknown[];
  if (
    rawEntries.length <= 0 ||
    rawEntries.length > MAX_OMP_WAYFINDER_ISSUES + 1
  ) {
    wayfinderArtifactError();
  }
  const entries: OmpWayfinderTrackerEntry[] = [];
  const paths = new Set<string>();
  for (const rawEntry of rawEntries) {
    if (
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      wayfinderArtifactError();
    }
    const entry = rawEntry as Readonly<Record<string, unknown>>;
    const path = entry["path"];
    if (typeof path !== "string") {
      wayfinderArtifactError();
    }
    const validatedPath = path as string;
    if (
      (validatedPath !== "map.md" &&
        !SAFE_WAYFINDER_ISSUE_PATH.test(validatedPath)) ||
      paths.has(validatedPath)
    ) {
      wayfinderArtifactError();
    }
    paths.add(validatedPath);
    const validated = validateWayfinderContent(validatedPath, entry["content"]);
    if (
      entry["bytes"] !== validated.bytes ||
      entry["digest"] !== validated.digest
    ) {
      wayfinderArtifactError();
    }
    entries.push(
      Object.freeze({
        path: validatedPath,
        bytes: validated.bytes,
        digest: validated.digest,
        content: validated.content,
      })
    );
  }
  const canonicalPaths = [
    "map.md",
    ...entries
      .filter((entry) => entry.path !== "map.md")
      .map((entry) => entry.path)
      .sort(),
  ];
  if (
    !paths.has("map.md") ||
    entries.some((entry, index) => entry.path !== canonicalPaths[index])
  ) {
    wayfinderArtifactError();
  }
  const bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  const digest = wayfinderArtifactDigestFor(
    expected.repositoryId,
    expected.runId,
    entries
  );
  if (
    bytes > MAX_OMP_WAYFINDER_TRACKER_BYTES ||
    record["bytes"] !== bytes ||
    record["digest"] !== digest
  ) {
    wayfinderArtifactError();
  }
  return Object.freeze({
    identity: OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY,
    repositoryId: expected.repositoryId,
    runId: expected.runId,
    bytes,
    digest,
    entries: Object.freeze(entries),
  });
};

export const requireSecureWayfinderDirectory = async (
  path: string
): Promise<void> => {
  const metadata = await lstat(path);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    isGroupOrOtherWritable(metadata.mode) ||
    (typeof process.getuid === "function" && metadata.uid !== process.getuid())
  ) {
    wayfinderArtifactError();
  }
};

const readSecureWayfinderFile = async (
  path: string,
  relativePath: string,
  openReadOnlyNoFollow: OpenReadOnlyNoFollow
): Promise<OmpWayfinderTrackerEntry> => {
  const before = await lstat(path);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    isGroupOrOtherWritableOrAnyExec(before.mode) ||
    (typeof process.getuid === "function" && before.uid !== process.getuid())
  ) {
    wayfinderArtifactError();
  }
  const maximum =
    relativePath === "map.md"
      ? MAX_OMP_WAYFINDER_MAP_BYTES
      : MAX_OMP_WAYFINDER_ISSUE_BYTES;
  if (before.size <= 0 || before.size > maximum) {
    wayfinderArtifactError();
  }
  const handle = await openReadOnlyNoFollow(path);
  try {
    const opened = await handle.stat();
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.nlink !== 1 ||
      !opened.isFile()
    ) {
      wayfinderArtifactError();
    }
    const buffer = await handle.readFile();
    const after = await handle.stat();
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      buffer.byteLength !== opened.size
    ) {
      wayfinderArtifactError();
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      wayfinderArtifactError();
    }
    const validated = validateWayfinderContent(relativePath, content);
    return Object.freeze({
      path: relativePath,
      bytes: validated.bytes,
      digest: validated.digest,
      content: validated.content,
    });
  } finally {
    await handle.close();
  }
};

export const captureOmpWayfinderTrackerArtifact = async (
  input: Readonly<{
    trackerDirectory: string;
    repositoryId: string;
    runId: string;
  }>,
  openReadOnlyNoFollow: OpenReadOnlyNoFollow
): Promise<OmpWayfinderTrackerArtifact> => {
  try {
    requireWayfinderBinding(input.repositoryId, input.runId);
    await requireSecureWayfinderDirectory(input.trackerDirectory);
    const rootEntries = (await readdir(input.trackerDirectory)).sort();
    if (
      rootEntries.some((entry) => entry !== "map.md" && entry !== "issues") ||
      !rootEntries.includes("map.md")
    ) {
      wayfinderArtifactError();
    }
    const entries: OmpWayfinderTrackerEntry[] = [
      await readSecureWayfinderFile(
        join(input.trackerDirectory, "map.md"),
        "map.md",
        openReadOnlyNoFollow
      ),
    ];
    if (rootEntries.includes("issues")) {
      const issuesDirectory = join(input.trackerDirectory, "issues");
      await requireSecureWayfinderDirectory(issuesDirectory);
      const issueNames = (await readdir(issuesDirectory)).sort();
      if (
        issueNames.length > MAX_OMP_WAYFINDER_ISSUES ||
        issueNames.some(
          (name) => !SAFE_WAYFINDER_ISSUE_PATH.test(`issues/${name}`)
        )
      ) {
        wayfinderArtifactError();
      }
      for (const name of issueNames) {
        entries.push(
          await readSecureWayfinderFile(
            join(issuesDirectory, name),
            `issues/${name}`,
            openReadOnlyNoFollow
          )
        );
      }
    }
    const bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
    return validateOmpWayfinderTrackerArtifact(
      {
        identity: OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY,
        repositoryId: input.repositoryId,
        runId: input.runId,
        bytes,
        digest: wayfinderArtifactDigestFor(
          input.repositoryId,
          input.runId,
          entries
        ),
        entries,
      },
      {
        repositoryId: input.repositoryId,
        runId: input.runId,
      }
    );
  } catch (error) {
    if (error instanceof OmpRequestError) throw error;
    return wayfinderArtifactError();
  }
};

export const sanitizeOmpWayfinderTrackerArtifact = (
  artifact: unknown,
  expected: Readonly<{ repositoryId: string; runId: string }>,
  explicitRedactions: readonly string[] = []
): OmpWayfinderTrackerArtifact => {
  const validated = validateOmpWayfinderTrackerArtifact(artifact, expected);
  const redactions = effectiveOmpRedactions(explicitRedactions);
  if (
    validated.entries.some((entry) => {
      return redactions.some((redaction) => entry.path.includes(redaction));
    })
  ) {
    wayfinderArtifactError();
  }
  const entries = validated.entries.map((entry) => {
    const redacted = redactOmpOutput(entry.content, redactions);
    const content = validateWayfinderContent(entry.path, redacted.value);
    return Object.freeze({
      path: entry.path,
      bytes: content.bytes,
      digest: content.digest,
      content: content.content,
    });
  });
  const bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  return validateOmpWayfinderTrackerArtifact(
    {
      identity: OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY,
      repositoryId: validated.repositoryId,
      runId: validated.runId,
      bytes,
      digest: wayfinderArtifactDigestFor(
        validated.repositoryId,
        validated.runId,
        entries
      ),
      entries,
    },
    expected
  );
};
