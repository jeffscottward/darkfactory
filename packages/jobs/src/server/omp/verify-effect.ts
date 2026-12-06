// What: Verification phase execution: artifact verification, trusted manifest check and Docker verifier run.
// Used by: packages/jobs/src/server/omp/execute.ts.
import { required } from "../shared/required.ts";
import {
  INJECTED_VERIFIER_MANIFEST_DIGEST,
  type OmpCliAdapterOptions,
  type OmpExecutionRequest,
  type OmpExecutionResult,
  type OmpExecutionStatus,
  type OmpImplementationArtifact,
  OmpProcessTerminationError,
  type OmpScopedChange,
  type OmpVerificationAttempt,
  type OmpVerifierRunnerResult,
  type OmpWorktree,
  OmpWorkspaceCleanupError,
  releaseWithoutMaskingProcessTermination,
} from "./constants-and-types.ts";
import {
  implementationArtifactFor,
  scopedChangeFor,
} from "./implementation-artifact.ts";
import { implementationBaselineFor, manifestFor } from "./manifest.ts";
import { sanitizeOutput } from "./redaction.ts";
import { resolveDockerExecutable, runDockerVerifier } from "./verifier.ts";
import {
  type PreparedVerifierWorkspace,
  prepareVerifierWorkspace,
  verificationAttemptFor,
} from "./verifier-workspace.ts";
import {
  isVerifierControlPath,
  matchesTrustedVerifierManifest,
  type TrustedVerifierManifest,
} from "./verifier-manifest.ts";

export type VerifyResultBuilder = (
  status: OmpExecutionStatus,
  extras?: Readonly<{
    exitCode?: number | null;
    signal?: NodeJS.Signals | null;
    change?: OmpScopedChange;
    implementationArtifact?: OmpImplementationArtifact;
    verification?: OmpVerificationAttempt;
    durationMs?: number;
    retainAfterPersistence?: boolean;
  }>
) => OmpExecutionResult;

export const runVerifyEffect = async (
  input: Readonly<{
    options: OmpCliAdapterOptions;
    request: OmpExecutionRequest;
    worktree: OmpWorktree;
    cwd: string;
    scopePaths: readonly string[];
    sourceCwd: string;
    trustedVerifierManifest: TrustedVerifierManifest | null;
    redactions: readonly string[];
    timeoutMs: number;
    shutdownTimeoutMs: number;
    verifierMaxResultBytes: number;
    sessionDirectory: string;
    now: () => number;
    executionDurationMs: number;
    resultFor: VerifyResultBuilder;
  }>
): Promise<OmpExecutionResult> => {
  const {
    options,
    request,
    worktree,
    cwd,
    scopePaths,
    sourceCwd,
    trustedVerifierManifest,
    redactions,
    timeoutMs,
    shutdownTimeoutMs,
    verifierMaxResultBytes,
    sessionDirectory,
    now,
    executionDurationMs,
    resultFor,
  } = input;
  if (
    options.verificationRunner === null ||
    (options.verificationRunner === undefined &&
      options.verifierId === undefined)
  ) {
    return resultFor("failed", { exitCode: null, signal: null });
  }
  let verificationChange: OmpScopedChange;
  let verificationArtifact: OmpImplementationArtifact;
  try {
    verificationChange = scopedChangeFor(
      await implementationBaselineFor(worktree, scopePaths),
      await manifestFor(cwd, scopePaths)
    );
    if (verificationChange.changedPaths.some(isVerifierControlPath)) {
      return resultFor("failed", { change: verificationChange });
    }

    if (verificationChange.changedPaths.length === 0) {
      return resultFor("failed");
    }
    verificationArtifact = await implementationArtifactFor(
      worktree,
      verificationChange.changedPaths,
      verificationChange.changeHash
    );
    if (
      trustedVerifierManifest !== null &&
      !(await matchesTrustedVerifierManifest(cwd, trustedVerifierManifest))
    ) {
      return resultFor("failed", {
        change: verificationChange,
        implementationArtifact: verificationArtifact,
      });
    }
  } catch {
    return resultFor("failed");
  }

  let verifierResult: OmpVerifierRunnerResult;
  let verifierWorkspace: PreparedVerifierWorkspace | null = null;
  let verifierWorkspaceStable = true;
  let verifierExecutionError: unknown;
  try {
    verifierWorkspace = await prepareVerifierWorkspace({
      sourceCwd,
      sourceGitDirectory: worktree.sourceGitDirectory,
      retainedWorktree: worktree,
      artifact: verificationArtifact,
      scopePathInputs: request.scopePaths,
      trustedManifest: trustedVerifierManifest,
      repositoryConfigOverrides: worktree.repositoryConfigOverrides,
    });
    if (options.verificationRunner === undefined) {
      const dockerExecutable = await resolveDockerExecutable();
      verifierResult = await runDockerVerifier({
        dockerExecutable,
        workspace: verifierWorkspace.cwd,
        sessionDirectory,
        imageDigest: required(
          options.verifierImageDigest,
          "OMP verifier image digest"
        ),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        timeoutMs,
        shutdownTimeoutMs,
        maximumOutputBytes: verifierMaxResultBytes,
        redactions,
        now,
      });
    } else {
      verifierResult = await options.verificationRunner({
        cwd: verifierWorkspace.cwd,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    }
    const sanitizedVerifierOutput = sanitizeOutput(
      verifierResult.output.stdout,
      verifierResult.output.stderr,
      redactions,
      verifierMaxResultBytes,
      verifierResult.output.truncated
    );
    verifierResult = Object.freeze({
      ...verifierResult,
      output: Object.freeze({
        ...sanitizedVerifierOutput,
        redacted:
          sanitizedVerifierOutput.redacted || verifierResult.output.redacted,
      }),
    });
    try {
      const verifierPostArtifact = await implementationArtifactFor(
        Object.freeze({
          ...worktree,
          cwd: verifierWorkspace.cwd,
          clean: false,
        }),
        verificationChange.changedPaths,
        verificationChange.changeHash
      );
      if (
        verifierPostArtifact.digest !== verificationArtifact.digest ||
        verifierPostArtifact.content !== verificationArtifact.content ||
        (trustedVerifierManifest !== null &&
          !(await matchesTrustedVerifierManifest(
            verifierWorkspace.cwd,
            trustedVerifierManifest
          )))
      ) {
        verifierWorkspaceStable = false;
      }
    } catch {
      verifierWorkspaceStable = false;
    }
  } catch (error) {
    verifierExecutionError = error;
    if (
      error instanceof OmpProcessTerminationError ||
      error instanceof OmpWorkspaceCleanupError
    ) {
      throw error;
    }
    return resultFor("failed", {
      change: verificationChange,
      implementationArtifact: verificationArtifact,
      exitCode: null,
      signal: null,
    });
  } finally {
    if (verifierWorkspace !== null) {
      await releaseWithoutMaskingProcessTermination(
        verifierWorkspace.release,
        verifierExecutionError
      );
    }
  }
  let stableVerifierResult = verifierWorkspaceStable
    ? verifierResult
    : Object.freeze({ ...verifierResult, status: "failed" as const });
  try {
    const postChange = scopedChangeFor(
      await implementationBaselineFor(worktree, scopePaths),
      await manifestFor(cwd, scopePaths)
    );
    const postArtifact = await implementationArtifactFor(
      worktree,
      postChange.changedPaths,
      postChange.changeHash
    );
    if (
      postChange.changeHash !== verificationChange.changeHash ||
      postArtifact.digest !== verificationArtifact.digest
    ) {
      stableVerifierResult = Object.freeze({
        ...verifierResult,
        status: "failed",
      });
    }
  } catch {
    stableVerifierResult = Object.freeze({
      ...verifierResult,
      status: "failed",
    });
  }
  const manifestDigest =
    trustedVerifierManifest?.digest ?? INJECTED_VERIFIER_MANIFEST_DIGEST;
  const verifierImageIdentity =
    options.verificationRunner === undefined
      ? required(options.verifierImageDigest, "OMP verifier image digest")
      : `injected:${INJECTED_VERIFIER_MANIFEST_DIGEST}`;

  const verification = verificationAttemptFor(
    stableVerifierResult,
    verifierMaxResultBytes,
    verificationChange.changeHash,
    verificationArtifact.digest,
    manifestDigest,
    verifierImageIdentity
  );
  return resultFor(verification.status, {
    exitCode: verification.exitCode,
    signal: verifierResult.signal,
    durationMs: executionDurationMs + verification.durationMs,
    change: verificationChange,
    verification,
    implementationArtifact: verificationArtifact,
  });
};
