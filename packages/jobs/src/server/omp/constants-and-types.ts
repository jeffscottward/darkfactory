// What: Shared constants, types, error classes and base utilities for the OMP CLI adapter.
// Used by: packages/jobs/src/server/omp/omp.ts and packages/jobs/src/server/omp/*.ts.
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OmpModelGatewayOptions,
  OmpModelRelayError,
  type OmpModelRelaySession,
  type OmpModelRoute,
} from "../sandbox/model-relay.ts";

export const DEFAULT_OMP_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_OMP_MAX_OUTPUT_BYTES = 32 * 1024;
export const MAX_OMP_INSTRUCTION_BYTES = 32 * 1024;
export const MAX_OMP_REDACTIONS = 64;
export const DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES = 32 * 1024;
export const OMP_VERIFIER_COMMAND_IDENTITY = "darkfactory-verify-core-v2";
export const OMP_VERIFIER_CONFIG_DIGEST =
  "d2799b335dd76e228f22ef6fd168364ad9c1c37f26ed8b07ce1eb4d06b2a5c8e";
export const OMP_VERIFIER_ARGUMENTS = Object.freeze([
  "/usr/local/bin/bun",
  "/opt/darkfactory-verifier/runner.ts",
  "--config",
  "/opt/darkfactory-verifier/checks.json",
  "--workspace",
  "/workspace",
  "--output",
  "/output/result.json",
] as const);
export const OMP_VERIFIER_ARGV_IDENTITY =
  "0970fa90d3ab277f28b29a75762d2e81be2a9b60fc280d4122a663ac57ff2eff";
export const OMP_VERIFIER_MEMORY = "2g";
export const OMP_VERIFIER_MEMORY_SWAP = "2g";
export const OMP_VERIFIER_CPUS = "2";
// The pids limit counts threads. Each Vite-based tool (vitest, vinext) starts
// about 35, and the operations check runs a Vitest worker next to `vitest list`
// processes, two at a time under this CPU quota
// (scripts/ci/test-invariants.test.ts).
export const OMP_VERIFIER_PIDS = "512";
export const OMP_VERIFIER_FILE_SIZE = "67108864";
export const OMP_VERIFIER_NOFILE = "1024";
export const OMP_VERIFIER_OUTPUT_TMPFS =
  "rw,noexec,nosuid,nodev,size=512m,nr_inodes=65536,mode=1777";
export const OMP_VERIFIER_CACHE_TMPFS =
  "rw,noexec,nosuid,nodev,size=256m,nr_inodes=32768,mode=1777";
// /tmp allows exec (Docker's tmpfs default is noexec) because the verified test
// suite creates and runs helper executables; /output and /cache stay noexec.
// The boundary is the container: no network, read-only root, no capabilities,
// a non-root user and resource limits.
export const OMP_VERIFIER_TMP_TMPFS =
  "rw,exec,nosuid,nodev,size=64m,nr_inodes=8192,mode=1777";
export const INJECTED_VERIFIER_MANIFEST_DIGEST = createHash("sha256")
  .update("darkfactory-injected-verifier-v1")
  .digest("hex");

export const OMP_IMPLEMENTATION_ARTIFACT_IDENTITY =
  "workflow-implementation-artifact-v1";
export const OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY =
  "wayfinder-local-markdown-v1";
export const MAX_OMP_WAYFINDER_MAP_BYTES = 128 * 1024;
export const MAX_OMP_WAYFINDER_ISSUE_BYTES = 64 * 1024;
export const MAX_OMP_WAYFINDER_ISSUES = 64;
export const MAX_OMP_WAYFINDER_TRACKER_BYTES = 512 * 1024;
export const SAFE_WAYFINDER_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const SAFE_WAYFINDER_ISSUE_PATH =
  /^issues\/(?:0[1-9]|[1-9][0-9])-[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.md$/u;
export const UNSUPPORTED_WAYFINDER_CONTENT =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

export type OmpCommand = "print";
export type OmpEffectKind = "plan" | "implement" | "verify";
export type OmpSkillProfile = "wayfinder";

export type OmpExecutionRequest = Readonly<{
  command: OmpCommand;
  workspaceId: string;
  effectKind: OmpEffectKind;
  instruction: string;
  cwd: string;
  scopePaths: readonly string[];
  redactions?: readonly string[];
  signal?: AbortSignal;
  recovery?: OmpImplementationRecovery;
  skillProfile?: OmpSkillProfile;
}>;

export type OmpExecutionStatus =
  | "succeeded"
  | "failed"
  | "timed-out"
  | "aborted"
  | "output-limit"
  | "no-changes";

export type OmpSanitizedOutput = Readonly<{
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  redacted: boolean;
}>;
export type OmpApprovedVerifierId = typeof OMP_VERIFIER_COMMAND_IDENTITY;

export type OmpVerificationAttempt = Readonly<{
  commandIdentity: OmpApprovedVerifierId;
  imageDigest: string;
  configDigest: typeof OMP_VERIFIER_CONFIG_DIGEST;
  argvIdentity: typeof OMP_VERIFIER_ARGV_IDENTITY;
  implementationChangeDigest: string;
  implementationArtifactDigest: string;
  manifestDigest: string;
  status: Exclude<OmpExecutionStatus, "no-changes">;
  exitCode: number | null;
  durationMs: number;
  resultBytes: number;
  resultSummary: string;
  digest: string | null;
}>;

export const ompVerificationDigestFor = (
  input: Readonly<{
    commandIdentity: OmpApprovedVerifierId;
    imageDigest: string;
    configDigest: typeof OMP_VERIFIER_CONFIG_DIGEST;
    argvIdentity: typeof OMP_VERIFIER_ARGV_IDENTITY;
    implementationChangeDigest: string;
    implementationArtifactDigest: string;
    manifestDigest: string;
    exitCode: 0;
    resultSummary: string;
  }>
): string => {
  return createHash("sha256")
    .update(
      JSON.stringify({
        commandIdentity: input.commandIdentity,
        imageDigest: input.imageDigest,
        configDigest: input.configDigest,
        argvIdentity: input.argvIdentity,
        implementationChangeDigest: input.implementationChangeDigest,
        implementationArtifactDigest: input.implementationArtifactDigest,
        manifestDigest: input.manifestDigest,
        exitCode: input.exitCode,
        resultSummary: input.resultSummary,
      })
    )
    .digest("hex");
};

export type OmpImplementationArtifact = Readonly<{
  identity: typeof OMP_IMPLEMENTATION_ARTIFACT_IDENTITY;
  bytes: number;
  digest: string;
  content: string;
  sourceHead: string;
  workspaceKey: string;
  ownerNonce: string;
  changeHash: string;
}>;

export type OmpWayfinderTrackerEntry = Readonly<{
  path: string;
  bytes: number;
  digest: string;
  content: string;
}>;

export type OmpWayfinderTrackerArtifact = Readonly<{
  identity: typeof OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY;
  repositoryId: string;
  runId: string;
  bytes: number;
  digest: string;
  entries: readonly OmpWayfinderTrackerEntry[];
}>;

export type OmpImplementationRecovery = Readonly<{
  artifact: OmpImplementationArtifact;
  changeHash: string;
}>;

export type OmpRetainedWorkspaceCleanupRequest = Readonly<{
  cwd: string;
  recovery: OmpImplementationRecovery;
  signal?: AbortSignal;
  deadlineAtMs?: number;
}>;

export type OmpImplementationArtifactEntry =
  | Readonly<{ path: string; kind: "directory" }>
  | Readonly<{ path: string; kind: "deleted" }>
  | Readonly<{ path: string; kind: "symlink"; target: string }>
  | Readonly<{
      path: string;
      kind: "file";
      mode: number;
      contentBase64: string;
    }>;

export type DecodedOmpImplementationArtifact = Readonly<{
  sourceHead: string;
  workspaceKey: string;
  ownerNonce: string;
  changeHash: string;
  entries: readonly OmpImplementationArtifactEntry[];
}>;

export type OmpPersistenceDisposition = "persisted" | "retry" | "unpersisted";

export type OmpExecutionLifecycle = Readonly<{
  finalize: (disposition: OmpPersistenceDisposition) => Promise<void>;
}>;

export type OmpVerifierRunnerResult = Readonly<{
  status: Exclude<OmpExecutionStatus, "no-changes">;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  output: OmpSanitizedOutput;
}>;

export type OmpVerifierRunner = (
  request: Readonly<{
    cwd: string;
    signal?: AbortSignal;
  }>
) => Promise<OmpVerifierRunnerResult>;

export type OmpScopedChange = Readonly<{
  changeHash: string;
  changedPaths: readonly string[];
}>;

export type OmpExecutionResult = Readonly<{
  command: OmpCommand;
  status: OmpExecutionStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  output: OmpSanitizedOutput;
  change: OmpScopedChange | null;
  verification?: OmpVerificationAttempt | null;
  implementationArtifact?: OmpImplementationArtifact | null;
  wayfinderTrackerArtifact?: OmpWayfinderTrackerArtifact;
  lifecycle?: OmpExecutionLifecycle;
}>;

export type OmpCliAdapter = Readonly<{
  execute: (request: OmpExecutionRequest) => Promise<OmpExecutionResult>;
  cleanupRetainedWorkspace: (
    request: OmpRetainedWorkspaceCleanupRequest
  ) => Promise<void>;
}>;

export type OmpFilesystemSandboxBackend = Readonly<{
  requireAvailable: () => Promise<void>;
}>;

// Linux OMP runs have no network and reach only their own model through a
// per-run relay to a local `omp auth-gateway` (model-relay.ts).
export type OmpModelRelayBackend = Readonly<{
  // Checks the gateway before a run and returns the one model the run may
  // use. Fails closed with OmpConfigurationError.
  route: (
    gateway: OmpModelGatewayOptions | undefined
  ) => Promise<OmpModelRoute>;
  open: (route: OmpModelRoute) => Promise<OmpModelRelaySession>;
}>;

export type OmpCliAdapterOptions = Readonly<{
  repositoriesRoot: string;
  executable?: string;
  allowedExecutables?: readonly string[];
  allowedCommands?: readonly OmpCommand[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  shutdownTimeoutMs?: number;
  verificationRunner?: OmpVerifierRunner | null;
  verifierId?: OmpApprovedVerifierId;
  verifierImageDigest?: string;

  verifierMaxResultBytes?: number;

  now?: () => number;
  filesystemSandboxBackend?: OmpFilesystemSandboxBackend;
  wayfinderSkillsRoot?: string;
  // Required on Linux: the local gateway that holds the model credentials.
  modelGateway?: OmpModelGatewayOptions;
  modelRelayBackend?: OmpModelRelayBackend;
}>;

export class OmpConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OmpConfigurationError";
  }
}

export class OmpRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OmpRequestError";
  }
}

export class OmpProcessTerminationError extends OmpRequestError {
  constructor() {
    super("OMP owned process tree did not exit");
    this.name = "OmpProcessTerminationError";
  }
}
export class OmpWorkspaceCleanupError extends OmpRequestError {
  constructor() {
    super("OMP owned workspace cleanup failed");
    this.name = "OmpWorkspaceCleanupError";
  }
}
export class OmpWorkspaceBusyError extends OmpRequestError {
  constructor() {
    super("OMP workspace is still live-owned");
    this.name = "OmpWorkspaceBusyError";
  }
}

export const releaseWithoutMaskingProcessTermination = async (
  release: () => Promise<void>,
  primaryError: unknown
): Promise<void> => {
  try {
    await release();
  } catch (releaseError) {
    if (primaryError instanceof OmpProcessTerminationError) throw primaryError;
    throw releaseError;
  }
  if (primaryError instanceof OmpProcessTerminationError) throw primaryError;
};

export const hasDependencyPathSegment = (path: string): boolean => {
  return path
    .split("/")
    .some((segment) => segment.toLowerCase() === "node_modules");
};

export const DEFAULT_ALLOWED_EXECUTABLES = Object.freeze(["omp"]);
export const DEFAULT_ALLOWED_COMMANDS = Object.freeze(["print"] as const);
export const SANDBOX_EXECUTABLE = "/usr/bin/sandbox-exec";
export const LINUX_GIT_EXECUTABLE = "/usr/bin/git";
export const XCODE_SELECT_LINK = "/var/db/xcode_select_link";
export const DEFAULT_APPLE_DEVELOPER_DIRECTORIES = Object.freeze([
  "/Library/Developer/CommandLineTools",
  "/Applications/Xcode.app/Contents/Developer",
]);
export const OMP_WORKTREES_DIRECTORY = join(
  tmpdir(),
  "darkfactory-omp-worktrees"
);
export const MAX_GIT_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_OMP_SHUTDOWN_TIMEOUT_MS = 10_000;
export const GIT_SAFE_CONFIG_ARGUMENTS = Object.freeze([
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "diff.trustExitCode=false",
  "-c",
  "submodule.recurse=false",
] as const);
export const MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES = 16 * 1024;
export const OMP_TOOLS_BY_EFFECT = Object.freeze({
  plan: Object.freeze(["read", "grep", "glob"]),
  implement: Object.freeze(["read", "grep", "glob", "edit", "write"]),
  verify: Object.freeze(["read", "grep", "glob"]),
} satisfies Readonly<Record<OmpEffectKind, readonly string[]>>);
export const OMP_WAYFINDER_SKILLS = Object.freeze([
  "wayfinder",
  "setup-matt-pocock-skills",
  "grilling",
  "domain-modeling",
  "prototype",
  "research",
  "to-spec",
  "to-tickets",
] as const);
export const OMP_WAYFINDER_TOOLS = Object.freeze([
  "read",
  "grep",
  "glob",
  "edit",
  "write",
  "task",
  "web_search",
] as const);
export const MAX_OMP_SKILL_BUNDLE_ENTRIES = 512;
export const MAX_OMP_SKILL_BUNDLE_BYTES = 2 * 1024 * 1024;
export const SANDBOX_SYSTEM_READ_DIRECTORIES = Object.freeze([
  "/System",
  "/Library/Apple",
  "/usr/lib",
  "/usr/share",
  "/private/etc/ssl",
] as const);
export const SANDBOX_SYSTEM_READ_FILES = Object.freeze([
  "/dev/null",
  "/dev/random",
  "/dev/urandom",
  "/private/etc/hosts",
  "/private/etc/resolv.conf",
] as const);
export const MAX_OMP_MANIFEST_ENTRIES = 20_000;
export const MAX_OMP_MANIFEST_BYTES = 256 * 1024 * 1024;
export const MAX_OMP_CHANGED_PATHS = 512;
export const MAX_OMP_CHANGED_PATH_BYTES = 8 * 1024;
export const VERIFIER_MANIFEST_MAX_ENTRIES = 4096;
export const VERIFIER_MANIFEST_MAX_BYTES = 32 * 1024 * 1024;
export const VERIFIER_MANIFEST_SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".turbo",
  ".vinext",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "playwright-report",
  "test-results",
]);
export const VERIFIER_ROOT_CONTROL_FILES = new Set([
  ".markdownlint-cli2.jsonc",
  "biome.jsonc",
  "package.json",
  "playwright.config.ts",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "tsconfig.json",
  "turbo.json",
  "vitest.config.ts",
]);

export const SENSITIVE_SCOPE_SEGMENTS = new Set([
  ".aws",
  ".circleci",
  ".claude",
  ".codex",
  ".config",
  ".git",
  ".github",
  ".gitlab",
  ".omp",
  ".ssh",
]);
export const SENSITIVE_REPOSITORY_PATHS = Object.freeze([
  ".aws",
  ".claude",
  ".codex",
  ".config",
  ".env",
  ".env.local",
  ".env.production",
  ".git",
  ".netrc",
  ".npmrc",
  ".omp",
  ".pypirc",
  ".ssh",
] as const);

export const requireBoundedInteger = (
  value: number,
  name: string,
  maximum: number
): number => {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new OmpConfigurationError(
      `${name} must be a positive bounded integer`
    );
  }
  return value;
};

export const pathExists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

export const HASH_PATTERN = /^[a-f0-9]{64}$/u;
export const SOURCE_HEAD_PATTERN = /^[a-f0-9]{40,64}$/u;
export const OWNER_NONCE_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const DOCKER_IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;

export const artifactError = (): never => {
  throw new OmpRequestError("OMP implementation artifact is invalid");
};

export const modelRelayConfigurationError = (
  error: unknown
): OmpConfigurationError =>
  new OmpConfigurationError(
    error instanceof OmpModelRelayError
      ? error.message
      : "OMP model relay failed to start"
  );

// nsenter must be as trustworthy as bwrap; the token file, the gateway and the
// model are checked before every run, so a run never starts without them.

export type OmpManifest = ReadonlyMap<string, string>;

export type GitOperationBoundary = Readonly<{
  readablePaths: readonly string[];
  writablePaths: readonly string[];
}>;
export type GitExecutionOptions = Readonly<{
  signal?: AbortSignal;
  deadlineAtMs?: number;
  allowFork?: boolean;
}>;

export type OmpWorktree = Readonly<{
  cwd: string;
  sourceHead: string;
  workspaceKey: string;
  ownerNonce: string;
  sourceGitDirectory: string;
  repositoryConfigOverrides: readonly string[];
  release: () => Promise<void>;
  dispose: () => Promise<void>;
  persistOwnership: (artifact: OmpImplementationArtifact) => Promise<void>;
  clean: boolean;
}>;

export type WorkspaceLock = Readonly<{
  nonce: string;
  owns: () => Promise<boolean>;
  release: () => Promise<void>;
}>;
