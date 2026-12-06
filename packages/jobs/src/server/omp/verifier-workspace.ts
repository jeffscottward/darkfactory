// What: Read-only verifier workspace provisioning and verification attempt digesting.
// Used by: packages/jobs/src/server/omp/verify-effect.ts.
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  symlink,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { withWorldReadMode } from "../shared/posix-mode.ts";
import {
  OMP_VERIFIER_ARGV_IDENTITY,
  OMP_VERIFIER_COMMAND_IDENTITY,
  OMP_VERIFIER_CONFIG_DIGEST,
  OMP_WORKTREES_DIRECTORY,
  type OmpImplementationArtifact,
  OmpRequestError,
  type OmpVerificationAttempt,
  type OmpVerifierRunnerResult,
  type OmpWorktree,
  OmpWorkspaceCleanupError,
  ompVerificationDigestFor,
  pathExists,
  releaseWithoutMaskingProcessTermination,
} from "./constants-and-types.ts";
import {
  applyOmpImplementationArtifact,
  decodeOmpImplementationArtifact,
  implementationArtifactFor,
  scopedChangeFor,
} from "./implementation-artifact.ts";
import { manifestFor } from "./manifest.ts";
import {
  matchesTrustedVerifierManifest,
  type TrustedVerifierManifest,
} from "./verifier-manifest.ts";

import { resolveScopePaths } from "./paths.ts";
import { truncateOmpUtf8 } from "./redaction.ts";
import { runGit } from "./sandbox.ts";
import {
  acquireWorkspaceLock,
  persistOwnershipMarker,
  requireOwnershipMarker,
} from "./workspace-lock.ts";
import { disposeOwnedWorktree } from "./worktree.ts";

export type PreparedVerifierWorkspace = Readonly<{
  cwd: string;
  release: () => Promise<void>;
}>;

const provisionVerifierWorkspacePackages = async (
  cwd: string
): Promise<void> => {
  const packagesRoot = join(cwd, "packages");
  const packageDirectories = await readdir(packagesRoot);
  if (packageDirectories.length > 256) {
    throw new OmpRequestError("OMP verifier workspace has too many packages");
  }
  const scopeDirectory = join(cwd, "node_modules", "@darkfactory");
  await mkdir(scopeDirectory, { recursive: true, mode: 0o700 });
  for (const directory of packageDirectories.sort()) {
    if (!/^[A-Za-z0-9._-]{1,128}$/u.test(directory)) {
      throw new OmpRequestError("OMP verifier package directory is invalid");
    }
    const packageDirectory = join(packagesRoot, directory);
    const metadata = await lstat(packageDirectory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new OmpRequestError("OMP verifier package directory is invalid");
    }
    const manifest = JSON.parse(
      await readFile(join(packageDirectory, "package.json"), "utf8")
    ) as Readonly<{ name?: unknown }>;
    if (
      typeof manifest.name !== "string" ||
      !/^@darkfactory\/[A-Za-z0-9._-]{1,128}$/u.test(manifest.name)
    ) {
      throw new OmpRequestError("OMP verifier package identity is invalid");
    }
    const packageName = manifest.name.slice("@darkfactory/".length);
    const linkPath = join(scopeDirectory, packageName);
    if (await pathExists(linkPath)) {
      throw new OmpRequestError("OMP verifier package link already exists");
    }
    await symlink(relative(scopeDirectory, packageDirectory), linkPath);
  }
};

// On Linux, Docker enforces host file modes, and the checkout follows the
// worker's umask (often 077), so the verifier's uid 65532 could read nothing.
// The worktrees root stays 0700, so this exposes nothing to other host users.
const grantVerifierReadAccess = async (path: string): Promise<void> => {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) return;
  if (!metadata.isDirectory()) {
    await chmod(path, withWorldReadMode(metadata.mode, false));
    return;
  }
  await chmod(path, withWorldReadMode(metadata.mode, true));
  for (const name of await readdir(path)) {
    await grantVerifierReadAccess(join(path, name));
  }
};

export const prepareVerifierWorkspace = async (
  input: Readonly<{
    sourceCwd: string;
    sourceGitDirectory: string;
    retainedWorktree: OmpWorktree;
    artifact: OmpImplementationArtifact;
    scopePathInputs: readonly string[];
    trustedManifest: TrustedVerifierManifest | null;
    repositoryConfigOverrides: readonly string[];
  }>
): Promise<PreparedVerifierWorkspace> => {
  const verifierKey = createHash("sha256")
    .update(`${input.artifact.workspaceKey}\0${input.artifact.digest}`)
    .digest("hex");
  const worktreesRoot = await realpath(OMP_WORKTREES_DIRECTORY);
  const verifierCwd = join(
    worktreesRoot,
    `${input.artifact.workspaceKey}.verify-${verifierKey}`
  );
  const lock = await acquireWorkspaceLock(
    `${verifierCwd}.lock`,
    input.artifact.ownerNonce
  );
  const cleanup = () =>
    disposeOwnedWorktree({
      lock,
      sourceCwd: input.sourceCwd,
      sourceGitDirectory: input.sourceGitDirectory,
      sourceHead: input.artifact.sourceHead,
      worktreesRoot,
      workspaceCwd: verifierCwd,
      workspaceKey: input.artifact.workspaceKey,
      ownerNonce: input.artifact.ownerNonce,
      repositoryConfigOverrides: input.repositoryConfigOverrides,
    });
  try {
    if (await pathExists(verifierCwd)) {
      await requireOwnershipMarker(
        input.sourceCwd,
        verifierCwd,
        input.artifact
      );
      await cleanup();
      return prepareVerifierWorkspace(input);
    }
    await runGit(
      ["worktree", "add", "--detach", verifierCwd, input.artifact.sourceHead],
      input.sourceCwd,
      Object.freeze({
        readablePaths: Object.freeze([
          input.sourceCwd,
          input.sourceGitDirectory,
          worktreesRoot,
        ]),
        writablePaths: Object.freeze([input.sourceGitDirectory, worktreesRoot]),
      }),
      input.repositoryConfigOverrides,
      Object.freeze({ allowFork: true })
    );
    await persistOwnershipMarker(input.sourceCwd, verifierCwd, input.artifact);
    const scopePaths = await resolveScopePaths(
      verifierCwd,
      input.scopePathInputs
    );
    const before = await manifestFor(verifierCwd, scopePaths);
    const decoded = decodeOmpImplementationArtifact(
      input.artifact,
      input.artifact.changeHash
    );
    await applyOmpImplementationArtifact(verifierCwd, decoded);
    const change = scopedChangeFor(
      before,
      await manifestFor(verifierCwd, scopePaths)
    );
    const reconstructionInput = Object.freeze({
      cwd: verifierCwd,
      sourceHead: input.artifact.sourceHead,
      workspaceKey: input.artifact.workspaceKey,
      ownerNonce: input.artifact.ownerNonce,
    });
    const reconstructed = await implementationArtifactFor(
      reconstructionInput,
      change.changedPaths,
      change.changeHash
    );
    if (
      change.changeHash !== input.artifact.changeHash ||
      reconstructed.digest !== input.artifact.digest ||
      reconstructed.content !== input.artifact.content
    ) {
      throw new OmpRequestError("OMP verifier reconstruction digest changed");
    }
    if (
      input.trustedManifest !== null &&
      !(await matchesTrustedVerifierManifest(
        verifierCwd,
        input.trustedManifest
      ))
    ) {
      throw new OmpRequestError("OMP verifier control manifest changed");
    }
    await provisionVerifierWorkspacePackages(verifierCwd);
    await grantVerifierReadAccess(verifierCwd);
    return Object.freeze({
      cwd: verifierCwd,
      release: async (): Promise<void> => {
        try {
          await cleanup();
        } catch (cleanupError) {
          await releaseWithoutMaskingProcessTermination(
            lock.release,
            cleanupError
          );
          throw new OmpWorkspaceCleanupError();
        }
      },
    });
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      await releaseWithoutMaskingProcessTermination(lock.release, cleanupError);
      throw new OmpWorkspaceCleanupError();
    }
    throw error;
  }
};

export const verificationAttemptFor = (
  result: OmpVerifierRunnerResult,
  maximumBytes: number,
  implementationChangeDigest: string,
  implementationArtifactDigest: string,
  manifestDigest: string,
  imageDigest: string
): OmpVerificationAttempt => {
  const rawSummary = [result.output.stdout, result.output.stderr]
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .join("\n");
  const boundedSummary = truncateOmpUtf8(rawSummary, maximumBytes);
  const resultSummary = boundedSummary.value;
  const resultBytes = boundedSummary.bytes;
  const outputLimited = result.output.truncated || boundedSummary.truncated;
  const succeeded =
    result.status === "succeeded" &&
    result.exitCode === 0 &&
    !outputLimited &&
    resultBytes > 0;
  const status = succeeded
    ? "succeeded"
    : outputLimited
      ? "output-limit"
      : result.status === "succeeded"
        ? "failed"
        : result.status;
  const digest = succeeded
    ? ompVerificationDigestFor({
        commandIdentity: OMP_VERIFIER_COMMAND_IDENTITY,
        imageDigest,
        configDigest: OMP_VERIFIER_CONFIG_DIGEST,
        argvIdentity: OMP_VERIFIER_ARGV_IDENTITY,
        implementationChangeDigest,
        implementationArtifactDigest,
        manifestDigest,
        exitCode: 0,
        resultSummary,
      })
    : null;
  return Object.freeze({
    commandIdentity: OMP_VERIFIER_COMMAND_IDENTITY,
    imageDigest,
    configDigest: OMP_VERIFIER_CONFIG_DIGEST,
    argvIdentity: OMP_VERIFIER_ARGV_IDENTITY,
    implementationChangeDigest,
    implementationArtifactDigest,
    manifestDigest,
    status,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    resultBytes,
    resultSummary,
    digest,
  });
};
