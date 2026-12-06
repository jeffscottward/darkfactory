// What: Docker verifier executable resolution, container arguments and bounded container execution.
// Used by: packages/jobs/src/server/omp/omp.ts and packages/jobs/src/server/omp/verify-effect.ts.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, realpath, stat, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  DOCKER_IMAGE_DIGEST_PATTERN,
  OMP_VERIFIER_ARGUMENTS,
  OMP_VERIFIER_ARGV_IDENTITY,
  OMP_VERIFIER_CONFIG_DIGEST,
  OMP_VERIFIER_CACHE_TMPFS,
  OMP_VERIFIER_CPUS,
  OMP_VERIFIER_FILE_SIZE,
  OMP_VERIFIER_MEMORY,
  OMP_VERIFIER_MEMORY_SWAP,
  OMP_VERIFIER_NOFILE,
  OMP_VERIFIER_OUTPUT_TMPFS,
  OMP_VERIFIER_PIDS,
  OMP_VERIFIER_TMP_TMPFS,
  OmpConfigurationError,
  OmpProcessTerminationError,
  type OmpVerifierRunnerResult,
} from "./constants-and-types.ts";
import { runOwnedProcess } from "./process.ts";

const DOCKER_EXECUTABLE_CANDIDATES = Object.freeze([
  "/usr/bin/docker",
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
] as const);

export const resolveDockerExecutable = async (): Promise<string> => {
  for (const candidate of DOCKER_EXECUTABLE_CANDIDATES) {
    try {
      await access(candidate, constants.X_OK);
      const canonical = await realpath(candidate);
      if ((await stat(canonical)).isFile()) {
        return canonical;
      }
    } catch {
      // Unusable candidate: continue with the next trusted location.
    }
  }
  throw new OmpConfigurationError("OMP Docker verifier backend is unavailable");
};

// A rootless or custom daemon is reached through DOCKER_HOST; only a local unix
// socket is accepted, and anything else fails closed.
const dockerHostEnvironment = (): Readonly<Record<string, string>> => {
  const host = process.env["DOCKER_HOST"];
  if (host === undefined || host === "") return {};
  if (!/^unix:\/\/\/[^\s\0]+$/u.test(host)) {
    throw new OmpConfigurationError(
      "OMP Docker verifier requires a local unix socket DOCKER_HOST"
    );
  }
  return { DOCKER_HOST: host };
};

const environmentForDocker = (sessionDirectory: string): NodeJS.ProcessEnv => ({
  DOCKER_CONFIG: sessionDirectory,
  HOME: sessionDirectory,
  NO_COLOR: "1",
  NODE_ENV: "production",
  LANG: "C",
  PATH: "/usr/bin:/bin",
  TMPDIR: sessionDirectory,
  ...dockerHostEnvironment(),
});

export const dockerVerifierArgumentsFor = (
  workspace: string,
  cidPath: string,
  imageDigest: string,
  containerName: string
): readonly string[] => {
  if (
    !(isAbsolute(workspace) && isAbsolute(cidPath)) ||
    workspace.includes("\0") ||
    cidPath.includes("\0") ||
    !DOCKER_IMAGE_DIGEST_PATTERN.test(imageDigest) ||
    !/^darkfactory-verifier-[a-f0-9-]{36}$/u.test(containerName)
  ) {
    throw new OmpConfigurationError(
      "OMP Docker verifier configuration is invalid"
    );
  }
  return Object.freeze([
    "run",
    "--pull=never",
    "--cidfile",
    cidPath,
    "--name",
    containerName,
    `--label=org.darkfactory.verifier.owner=${containerName}`,
    "--network=none",
    "--ipc=none",
    "--read-only",
    `--memory=${OMP_VERIFIER_MEMORY}`,
    `--memory-swap=${OMP_VERIFIER_MEMORY_SWAP}`,
    `--pids-limit=${OMP_VERIFIER_PIDS}`,
    `--cpus=${OMP_VERIFIER_CPUS}`,
    `--ulimit=fsize=${OMP_VERIFIER_FILE_SIZE}:${OMP_VERIFIER_FILE_SIZE}`,
    `--ulimit=nofile=${OMP_VERIFIER_NOFILE}:${OMP_VERIFIER_NOFILE}`,
    "--ulimit=cpu=300:300",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges=true",
    "--user=65532:65532",
    "--init",
    "--stop-timeout=2",
    "--workdir=/workspace",
    `--tmpfs=/tmp:${OMP_VERIFIER_TMP_TMPFS}`,
    `--tmpfs=/output:${OMP_VERIFIER_OUTPUT_TMPFS}`,
    `--tmpfs=/cache:${OMP_VERIFIER_CACHE_TMPFS}`,
    `--mount=type=bind,source=${workspace},target=/workspace,readonly,bind-propagation=rprivate`,
    "--env=CI=1",
    "--env=HOME=/tmp/home",
    "--env=NODE_ENV=test",
    "--env=NO_COLOR=1",
    "--env=TMPDIR=/tmp",
    "--env=XDG_CACHE_HOME=/cache",
    "--env=XDG_CONFIG_HOME=/cache/config",
    "--env=XDG_DATA_HOME=/cache/data",
    imageDigest,
    ...OMP_VERIFIER_ARGUMENTS,
  ]);
};

export const dockerCleanupBudgetFor = (
  deadlineAtMs: number,
  nowMs: number = Date.now()
): Readonly<{ timeoutMs: number; shutdownTimeoutMs: number }> => {
  const remaining = deadlineAtMs - nowMs;
  if (
    !(Number.isSafeInteger(deadlineAtMs) && Number.isSafeInteger(nowMs)) ||
    remaining < 2
  ) {
    throw new OmpProcessTerminationError();
  }
  const timeoutMs = Math.max(1, Math.floor(remaining / 2));
  return Object.freeze({
    timeoutMs,
    shutdownTimeoutMs: Math.max(1, remaining - timeoutMs),
  });
};

const cleanupDockerVerifierContainer = async (
  cleanup: Readonly<{
    input: Parameters<typeof runDockerVerifier>[0];
    result: OmpVerifierRunnerResult | undefined;
    cidPath: string;
    containerName: string;
    environment: ReturnType<typeof environmentForDocker>;
    verifierShutdownTimeoutMs: number;
  }>
): Promise<void> => {
  const {
    input,
    result,
    cidPath,
    containerName,
    environment,
    verifierShutdownTimeoutMs,
  } = cleanup;
  const cleanupTimeoutMs =
    result !== undefined &&
    (result.status === "succeeded" || result.status === "failed")
      ? input.shutdownTimeoutMs
      : Math.max(1, input.shutdownTimeoutMs - verifierShutdownTimeoutMs);
  const cleanupDeadlineAtMs = Date.now() + cleanupTimeoutMs;
  try {
    let cid: string | undefined;
    try {
      cid = (await readFile(cidPath, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const cleanupBudget = dockerCleanupBudgetFor(cleanupDeadlineAtMs);
    const removal = await runOwnedProcess({
      executable: input.dockerExecutable,
      arguments: ["container", "rm", "--force", "--volumes", containerName],
      cwd: input.sessionDirectory,
      environment,
      timeoutMs: cleanupBudget.timeoutMs,
      shutdownTimeoutMs: cleanupBudget.shutdownTimeoutMs,
      maximumOutputBytes: 4096,
      redactions: input.redactions,
      now: input.now,
      startError: "OMP Docker verifier cleanup failed to start",
    });
    if (removal.status !== "succeeded" || removal.exitCode !== 0) {
      const probeBudget = dockerCleanupBudgetFor(cleanupDeadlineAtMs);
      const probe = await runOwnedProcess({
        executable: input.dockerExecutable,
        arguments: [
          "container",
          "ls",
          "--all",
          "--quiet",
          "--no-trunc",
          `--filter=name=^/${containerName}$`,
        ],
        cwd: input.sessionDirectory,
        environment,
        timeoutMs: probeBudget.timeoutMs,
        shutdownTimeoutMs: probeBudget.shutdownTimeoutMs,
        maximumOutputBytes: 4096,
        redactions: input.redactions,
        now: input.now,
        startError: "OMP Docker verifier cleanup probe failed to start",
      });
      if (
        probe.status !== "succeeded" ||
        probe.exitCode !== 0 ||
        probe.output.stdout.trim().length > 0
      ) {
        throw new OmpProcessTerminationError();
      }
    }
    if (cid !== undefined && !/^[a-f0-9]{64}$/u.test(cid)) {
      throw new OmpProcessTerminationError();
    }
  } finally {
    await rm(cidPath, { force: true });
  }
};

export const runDockerVerifier = async (
  input: Readonly<{
    dockerExecutable: string;
    workspace: string;
    sessionDirectory: string;
    imageDigest: string;
    signal?: AbortSignal;
    timeoutMs: number;
    shutdownTimeoutMs: number;
    maximumOutputBytes: number;
    redactions: readonly string[];
    now: () => number;
  }>
): Promise<OmpVerifierRunnerResult> => {
  const verifierShutdownTimeoutMs = Math.max(
    1,
    Math.floor(input.shutdownTimeoutMs / 2)
  );
  const environment = environmentForDocker(input.sessionDirectory);
  const inspect = await runOwnedProcess({
    executable: input.dockerExecutable,
    arguments: [
      "image",
      "inspect",
      `--format={{.Id}}|{{index .Config.Labels "org.darkfactory.verifier.config-digest"}}|{{index .Config.Labels "org.darkfactory.verifier.argv-digest"}}`,
      input.imageDigest,
    ],
    cwd: input.sessionDirectory,
    environment,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    timeoutMs: Math.min(input.timeoutMs, 30_000),
    shutdownTimeoutMs: input.shutdownTimeoutMs,
    maximumOutputBytes: 4096,
    redactions: input.redactions,
    now: input.now,
    startError: "OMP Docker verifier inspection failed to start",
  });
  if (inspect.status !== "succeeded" || inspect.exitCode !== 0) {
    return inspect;
  }
  if (
    inspect.output.stdout.trim() !==
    `${input.imageDigest}|${OMP_VERIFIER_CONFIG_DIGEST}|${OMP_VERIFIER_ARGV_IDENTITY}`
  ) {
    throw new OmpConfigurationError(
      "OMP Docker verifier image digest mismatch"
    );
  }

  const containerName = `darkfactory-verifier-${randomUUID()}`;
  const cidPath = join(input.sessionDirectory, `${containerName}.cid`);
  let result: OmpVerifierRunnerResult | undefined;
  try {
    result = await runOwnedProcess({
      executable: input.dockerExecutable,
      arguments: dockerVerifierArgumentsFor(
        input.workspace,
        cidPath,
        input.imageDigest,
        containerName
      ),
      cwd: input.sessionDirectory,
      environment,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      timeoutMs: input.timeoutMs,
      shutdownTimeoutMs: verifierShutdownTimeoutMs,
      maximumOutputBytes: input.maximumOutputBytes,
      redactions: input.redactions,
      now: input.now,
      startError: "OMP Docker verifier failed to start",
    });
    return result;
  } finally {
    await cleanupDockerVerifierContainer({
      input,
      result,
      cidPath,
      containerName,
      environment,
      verifierShutdownTimeoutMs,
    });
  }
};
