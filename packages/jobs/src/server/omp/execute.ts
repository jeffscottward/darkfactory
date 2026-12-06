import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  OMP_MODEL_RELAY_EXTRA_STDIO,
  type OmpModelRelaySession,
  ompModelsConfigFor,
} from "../sandbox/model-relay.ts";
import { required } from "../shared/required.ts";
import {
  DEFAULT_ALLOWED_COMMANDS,
  DEFAULT_ALLOWED_EXECUTABLES,
  DEFAULT_OMP_MAX_OUTPUT_BYTES,
  DEFAULT_OMP_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_OMP_TIMEOUT_MS,
  artifactError,
  DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES,
  DOCKER_IMAGE_DIGEST_PATTERN,
  MAX_OMP_INSTRUCTION_BYTES,
  OMP_TOOLS_BY_EFFECT,
  OMP_VERIFIER_COMMAND_IDENTITY,
  OMP_WAYFINDER_SKILLS,
  OMP_WAYFINDER_TOOLS,
  type OmpCliAdapter,
  type OmpCliAdapterOptions,
  OmpConfigurationError,
  type OmpExecutionLifecycle,
  type OmpExecutionRequest,
  type OmpExecutionResult,
  type OmpExecutionStatus,
  type OmpImplementationArtifact,
  type OmpManifest,
  type OmpPersistenceDisposition,
  OmpProcessTerminationError,
  OmpRequestError,
  type OmpScopedChange,
  type OmpVerificationAttempt,
  type OmpVerifierRunnerResult,
  type OmpWayfinderTrackerArtifact,
  OmpWorkspaceCleanupError,
  requireBoundedInteger,
  SAFE_WAYFINDER_RUN_ID,
} from "./constants-and-types.ts";
import {
  applyOmpImplementationArtifact,
  decodeOmpImplementationArtifact,
  implementationArtifactFor,
  scopedChangeFor,
} from "./implementation-artifact.ts";
import { implementationBaselineFor, manifestFor } from "./manifest.ts";
import {
  isContainedPath,
  resolveExecutionCwd,
  resolveScopePaths,
  stageWayfinderSkills,
} from "./paths.ts";
import { runOwnedProcess } from "./process.ts";
import {
  abortedResult,
  captureInheritedOmpEnvironment,
  effectiveOmpRedactions,
  environmentForOmp,
  validateRedactions,
} from "./redaction.ts";
import { ompSandboxCommand } from "./sandbox.ts";
import {
  DEFAULT_FILESYSTEM_SANDBOX_BACKEND,
  DEFAULT_MODEL_RELAY_BACKEND,
  resolveOmpExecutable,
  sandboxPlatform,
} from "./sandbox-profiles.ts";
import {
  isVerifierControlPath,
  trustedVerifierManifestFor,
} from "./verifier-manifest.ts";
import {
  captureOmpWayfinderTrackerArtifact,
  type OpenReadOnlyNoFollow,
  requireSecureWayfinderDirectory,
  sanitizeOmpWayfinderTrackerArtifact,
} from "./wayfinder-tracker.ts";
import { createCleanupRetainedWorkspace } from "./retained-cleanup.ts";
import { runVerifyEffect } from "./verify-effect.ts";
import { requireOwnershipMarker } from "./workspace-lock.ts";
import { prepareWorktree } from "./worktree.ts";

export const createOmpCliAdapter = (
  options: OmpCliAdapterOptions,
  openReadOnlyNoFollow: OpenReadOnlyNoFollow
): OmpCliAdapter => {
  if (
    !isAbsolute(options.repositoriesRoot) ||
    options.repositoriesRoot.includes("\0")
  ) {
    throw new OmpConfigurationError("OMP repositories root must be absolute");
  }
  const wayfinderSkillsRoot =
    options.wayfinderSkillsRoot ?? join(homedir(), ".agents", "skills");
  if (!isAbsolute(wayfinderSkillsRoot) || wayfinderSkillsRoot.includes("\0")) {
    throw new OmpConfigurationError(
      "OMP Wayfinder skills root must be absolute"
    );
  }
  const executable = options.executable ?? "omp";
  const allowedExecutables =
    options.allowedExecutables ?? DEFAULT_ALLOWED_EXECUTABLES;
  const allowedCommands = options.allowedCommands ?? DEFAULT_ALLOWED_COMMANDS;
  if (!allowedExecutables.includes(executable)) {
    throw new OmpConfigurationError("OMP executable is not allowlisted");
  }
  if (
    options.verifierId !== undefined &&
    options.verifierId !== OMP_VERIFIER_COMMAND_IDENTITY
  ) {
    throw new OmpConfigurationError("OMP verifier is not approved");
  }
  if (
    options.verifierImageDigest !== undefined &&
    !DOCKER_IMAGE_DIGEST_PATTERN.test(options.verifierImageDigest)
  ) {
    throw new OmpConfigurationError("OMP verifier image digest is invalid");
  }
  if (
    options.verifierId === OMP_VERIFIER_COMMAND_IDENTITY &&
    options.verificationRunner === undefined &&
    options.verifierImageDigest === undefined
  ) {
    throw new OmpConfigurationError("OMP verifier image digest is required");
  }

  const timeoutMs = requireBoundedInteger(
    options.timeoutMs ?? DEFAULT_OMP_TIMEOUT_MS,
    "timeoutMs",
    60 * 60 * 1000
  );
  const maxOutputBytes = requireBoundedInteger(
    options.maxOutputBytes ?? DEFAULT_OMP_MAX_OUTPUT_BYTES,
    "maxOutputBytes",
    1024 * 1024
  );
  const shutdownTimeoutMs = requireBoundedInteger(
    options.shutdownTimeoutMs ?? DEFAULT_OMP_SHUTDOWN_TIMEOUT_MS,
    "shutdownTimeoutMs",
    60_000
  );
  const verifierMaxResultBytes = requireBoundedInteger(
    options.verifierMaxResultBytes ?? DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES,
    "verifierMaxResultBytes",
    1024 * 1024
  );
  const now = options.now ?? Date.now;
  const filesystemSandboxBackend =
    options.filesystemSandboxBackend ?? DEFAULT_FILESYSTEM_SANDBOX_BACKEND;
  const modelRelayBackend =
    options.modelRelayBackend ?? DEFAULT_MODEL_RELAY_BACKEND;

  const execute = async (
    request: OmpExecutionRequest
  ): Promise<OmpExecutionResult> => {
    if (!allowedCommands.includes(request.command)) {
      throw new OmpRequestError("OMP command is not allowlisted");
    }
    if (!["plan", "implement", "verify"].includes(request.effectKind)) {
      throw new OmpRequestError("OMP effect kind is invalid");
    }
    if (
      request.skillProfile !== undefined &&
      request.skillProfile !== "wayfinder"
    ) {
      throw new OmpRequestError("OMP skill profile is invalid");
    }
    if (request.skillProfile === "wayfinder" && request.effectKind !== "plan") {
      throw new OmpRequestError("OMP Wayfinder profile requires a plan effect");
    }
    if (
      request.skillProfile === "wayfinder" &&
      !SAFE_WAYFINDER_RUN_ID.test(request.workspaceId)
    ) {
      throw new OmpRequestError("OMP Wayfinder run identity is invalid");
    }
    const instructionBytes = Buffer.byteLength(request.instruction);
    if (
      instructionBytes === 0 ||
      instructionBytes > MAX_OMP_INSTRUCTION_BYTES
    ) {
      throw new OmpRequestError("OMP instruction must be 1-32768 UTF-8 bytes");
    }

    const explicitRedactions = request.redactions ?? [];
    validateRedactions(explicitRedactions);
    const inheritedEnvironment = captureInheritedOmpEnvironment();
    const redactions = effectiveOmpRedactions(
      explicitRedactions,
      inheritedEnvironment
    );
    if (request.signal?.aborted) return abortedResult(request.command);

    const sourceCwd = await resolveExecutionCwd(
      options.repositoriesRoot,
      request.cwd
    );
    const recovery =
      request.effectKind === "verify"
        ? request.recovery === undefined
          ? artifactError()
          : decodeOmpImplementationArtifact(
              request.recovery.artifact,
              request.recovery.changeHash
            )
        : undefined;
    if (recovery?.entries.some((entry) => isVerifierControlPath(entry.path))) {
      throw new OmpRequestError("OMP artifact changes verifier control inputs");
    }
    const trustedVerifierManifest =
      request.effectKind === "verify" &&
      options.verificationRunner === undefined &&
      options.verifierId === OMP_VERIFIER_COMMAND_IDENTITY
        ? await trustedVerifierManifestFor(sourceCwd)
        : null;
    await filesystemSandboxBackend.requireAvailable();
    // Linux: the sandbox has no network, so its model must be reachable through
    // the relay before anything else happens (fail closed).
    const modelRoute =
      sandboxPlatform() === "linux"
        ? await modelRelayBackend.route(options.modelGateway)
        : null;
    const ompExecutable = await resolveOmpExecutable(executable);
    let worktree = await prepareWorktree(
      sourceCwd,
      request.workspaceId,
      request.effectKind,
      recovery
    );
    let cwd: string;
    let scopePaths: readonly string[];
    let beforeManifest: OmpManifest | null;
    let sessionDirectory: string;
    try {
      cwd = worktree.cwd;
      scopePaths = await resolveScopePaths(cwd, request.scopePaths);
      if (recovery !== undefined) {
        if (!worktree.clean) {
          await requireOwnershipMarker(
            sourceCwd,
            cwd,
            required(request.recovery, "OMP recovery request").artifact
          );
          await worktree.dispose();
          worktree = await prepareWorktree(
            sourceCwd,
            request.workspaceId,
            request.effectKind,
            recovery
          );
          cwd = worktree.cwd;
          scopePaths = await resolveScopePaths(cwd, request.scopePaths);
        }
        await implementationBaselineFor(worktree, scopePaths);
        await worktree.persistOwnership(
          required(request.recovery, "OMP recovery request").artifact
        );
        await applyOmpImplementationArtifact(cwd, recovery);
        const recoveredChange = scopedChangeFor(
          await implementationBaselineFor(worktree, scopePaths),
          await manifestFor(cwd, scopePaths)
        );
        const recoveredArtifact = await implementationArtifactFor(
          worktree,
          recoveredChange.changedPaths,
          recoveredChange.changeHash
        );
        if (
          recoveredChange.changeHash !== recovery.changeHash ||
          recoveredArtifact.digest !==
            required(request.recovery, "OMP recovery request").artifact
              .digest ||
          recoveredArtifact.content !==
            required(request.recovery, "OMP recovery request").artifact.content
        ) {
          throw new OmpRequestError(
            "OMP recovered implementation digest changed"
          );
        }
      }
      beforeManifest =
        request.effectKind === "implement"
          ? await implementationBaselineFor(worktree, scopePaths)
          : null;
      sessionDirectory = await realpath(
        await mkdtemp(join(tmpdir(), "darkfactory-omp-"))
      );
    } catch (error) {
      try {
        await worktree.dispose();
      } catch {
        await worktree.release();
      }
      throw error;
    }

    try {
      let wayfinderTrackerDirectory: string | undefined;
      if (request.skillProfile === "wayfinder") {
        await stageWayfinderSkills(wayfinderSkillsRoot, sessionDirectory);
        const scratchDirectory = join(cwd, ".scratch");
        const trackerDirectory = join(scratchDirectory, request.workspaceId);
        try {
          await mkdir(scratchDirectory, { recursive: true, mode: 0o700 });
          await requireSecureWayfinderDirectory(scratchDirectory);
          await mkdir(trackerDirectory, { mode: 0o700 });
          await requireSecureWayfinderDirectory(trackerDirectory);
          wayfinderTrackerDirectory = await realpath(trackerDirectory);
          if (!isContainedPath(cwd, wayfinderTrackerDirectory)) {
            throw new Error("tracker directory escaped");
          }
        } catch {
          throw new OmpRequestError("OMP Wayfinder tracker path is invalid");
        }
      }
      const tools =
        request.skillProfile === "wayfinder"
          ? OMP_WAYFINDER_TOOLS
          : OMP_TOOLS_BY_EFFECT[request.effectKind];
      const skillArgument =
        request.skillProfile === "wayfinder"
          ? `--skills=${OMP_WAYFINDER_SKILLS.join(",")}`
          : "--no-skills";
      const ompArguments = [
        "-p",
        "--mode=text",
        ...(request.skillProfile === "wayfinder" ? ["--thinking=off"] : []),
        `--tools=${tools.join(",")}`,
        "--no-extensions",
        skillArgument,
        "--no-session",
        `--cwd=${cwd}`,
        `--session-dir=${sessionDirectory}`,
        ...(modelRoute === null ? [] : [`--model=${modelRoute.modelId}`]),
        request.instruction,
      ] as const;
      const command = await ompSandboxCommand({
        cwd,
        sessionDirectory,
        executable: ompExecutable,
        effectKind: request.effectKind,
        scopePaths,
        wayfinderTrackerDirectory,
        ompArguments,
      });
      let modelRelay: OmpModelRelaySession | null = null;
      let execution: OmpVerifierRunnerResult;
      try {
        if (modelRoute !== null) {
          // OMP reads models.yml from its agent directory, the session
          // directory; it routes the model's provider to the relay.
          await writeFile(
            join(sessionDirectory, "models.yml"),
            ompModelsConfigFor(modelRoute.modelId),
            { mode: 0o600 }
          );
          modelRelay = await modelRelayBackend.open(modelRoute);
        }
        execution = await runOwnedProcess({
          executable: command.executable,
          arguments: command.arguments,
          cwd,
          // Linux passes no provider keys: the sandbox holds no credentials.
          environment: environmentForOmp(
            sessionDirectory,
            modelRoute === null
              ? inheritedEnvironment
              : { PATH: inheritedEnvironment["PATH"] }
          ),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          timeoutMs,
          shutdownTimeoutMs,
          maximumOutputBytes: maxOutputBytes,
          redactions,
          now,
          startError: "OMP process failed to start",
          ...(modelRelay === null
            ? {}
            : {
                extraStdio: OMP_MODEL_RELAY_EXTRA_STDIO,
                prepare: modelRelay.attach,
              }),
          ...(command.processFilter === undefined
            ? {}
            : { processFilter: command.processFilter }),
        });
      } finally {
        await modelRelay?.close();
      }
      const lifecycleFor = (
        retainWhenPersisted: boolean,
        status: OmpExecutionStatus
      ): OmpExecutionLifecycle => {
        let finalization: Promise<void> | undefined;
        return Object.freeze({
          finalize: (disposition: OmpPersistenceDisposition): Promise<void> => {
            finalization ??= (async (): Promise<void> => {
              try {
                const retain =
                  request.effectKind === "verify"
                    ? disposition !== "persisted" || status !== "succeeded"
                    : request.effectKind === "implement" &&
                      disposition === "persisted" &&
                      retainWhenPersisted;
                if (retain) {
                  await worktree.release();
                } else await worktree.dispose();
              } catch (error) {
                if (error instanceof OmpProcessTerminationError) throw error;
                throw new OmpWorkspaceCleanupError();
              }
            })();
            return finalization;
          },
        });
      };
      const resultFor = (
        status: OmpExecutionStatus,
        input: Readonly<{
          exitCode?: number | null;
          signal?: NodeJS.Signals | null;
          durationMs?: number;
          change?: OmpScopedChange | null;
          verification?: OmpVerificationAttempt | null;
          implementationArtifact?: OmpImplementationArtifact | null;
          wayfinderTrackerArtifact?: OmpWayfinderTrackerArtifact;
          retainAfterPersistence?: boolean;
        }> = {}
      ): OmpExecutionResult =>
        Object.freeze({
          command: request.command,
          status,
          exitCode: input.exitCode ?? execution.exitCode,
          signal: input.signal ?? execution.signal,
          durationMs: input.durationMs ?? execution.durationMs,
          output: execution.output,
          change: input.change ?? null,
          verification: input.verification ?? null,
          implementationArtifact: input.implementationArtifact ?? null,
          ...(input.wayfinderTrackerArtifact === undefined
            ? {}
            : { wayfinderTrackerArtifact: input.wayfinderTrackerArtifact }),
          lifecycle: lifecycleFor(
            input.retainAfterPersistence ?? false,
            status
          ),
        });

      if (execution.status !== "succeeded") {
        return resultFor(execution.status);
      }

      if (request.skillProfile === "wayfinder") {
        try {
          return resultFor("succeeded", {
            wayfinderTrackerArtifact: sanitizeOmpWayfinderTrackerArtifact(
              await captureOmpWayfinderTrackerArtifact(
                {
                  trackerDirectory: required(
                    wayfinderTrackerDirectory,
                    "Wayfinder tracker directory"
                  ),
                  repositoryId: request.cwd,
                  runId: request.workspaceId,
                },
                openReadOnlyNoFollow
              ),
              {
                repositoryId: request.cwd,
                runId: request.workspaceId,
              },
              redactions
            ),
          });
        } catch {
          return resultFor("failed");
        }
      }

      if (request.effectKind === "verify") {
        return await runVerifyEffect({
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
          executionDurationMs: execution.durationMs,
          resultFor,
        });
      }

      if (request.effectKind !== "implement") {
        return resultFor("succeeded");
      }

      let change: OmpScopedChange;
      try {
        change = scopedChangeFor(
          required(beforeManifest, "OMP implementation baseline manifest"),
          await manifestFor(cwd, scopePaths)
        );
      } catch {
        return resultFor("failed");
      }
      if (change.changedPaths.length === 0) {
        return resultFor("no-changes", { change });
      }
      let implementationArtifact: OmpImplementationArtifact;
      try {
        implementationArtifact = await implementationArtifactFor(
          worktree,
          change.changedPaths,
          change.changeHash
        );
        await worktree.persistOwnership(implementationArtifact);
      } catch {
        return resultFor("failed", { change });
      }
      return resultFor("succeeded", {
        change,
        implementationArtifact,
        retainAfterPersistence: true,
      });
    } catch (error) {
      if (error instanceof OmpProcessTerminationError) throw error;
      try {
        await worktree.dispose();
      } catch (cleanupError) {
        await worktree.release();
        if (cleanupError instanceof OmpProcessTerminationError)
          throw cleanupError;
      }
      throw error;
    } finally {
      await rm(sessionDirectory, { recursive: true, force: true });
    }
  };
  const cleanupRetainedWorkspace = createCleanupRetainedWorkspace({
    repositoriesRoot: options.repositoriesRoot,
    shutdownTimeoutMs,
  });
  return Object.freeze({ execute, cleanupRetainedWorkspace });
};
