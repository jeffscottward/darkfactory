// What: macOS Seatbelt and Linux Bubblewrap sandbox profiles, executable checks and backend probes.
// Used by: packages/jobs/src/server/omp/sandbox.ts and packages/jobs/src/server/omp/execute.ts.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { Writable } from "node:stream";
import {
  BUBBLEWRAP_EXECUTABLE,
  BUBBLEWRAP_PROBE_ARGUMENTS,
  bubblewrapFilteredProbeArguments,
  PROCESS_FILTER_PROBE_OUTPUT,
} from "../sandbox/bubblewrap.ts";
import {
  NSENTER_EXECUTABLE,
  openOmpModelRelay,
  readOmpModelGatewayToken,
  requireOmpModelGateway,
} from "../sandbox/model-relay.ts";
import {
  hasAnyExecuteBit,
  isGroupOrOtherWritable,
  permissionBits,
} from "../shared/posix-mode.ts";
import { processFilterFor, sendProcessFilter } from "../sandbox/seccomp.ts";
import {
  DEFAULT_APPLE_DEVELOPER_DIRECTORIES,
  modelRelayConfigurationError,
  OmpConfigurationError,
  type OmpEffectKind,
  type OmpFilesystemSandboxBackend,
  type OmpModelRelayBackend,
  OmpRequestError,
  SANDBOX_EXECUTABLE,
  SANDBOX_SYSTEM_READ_DIRECTORIES,
  SANDBOX_SYSTEM_READ_FILES,
  SENSITIVE_REPOSITORY_PATHS,
} from "./constants-and-types.ts";

export const isApprovedAppleDeveloperDirectory = (path: string): boolean => {
  return (
    path === DEFAULT_APPLE_DEVELOPER_DIRECTORIES[0] ||
    /^\/Applications\/[^/]+\.app\/Contents\/Developer$/u.test(path)
  );
};

const isStandardApplicationsDirectory = (
  path: string,
  uid: number,
  gid: number,
  mode: number
): boolean => {
  return (
    path === "/Applications" &&
    uid === 0 &&
    gid === 80 &&
    permissionBits(mode) === 0o775
  );
};

// The executable and every ancestor directory must be root-owned and not
// writable by group or others, so no other user can swap what runs.
export const isSecureRootOwnedExecutable = async (
  path: string
): Promise<boolean> => {
  let candidate = path;
  let executable = true;
  while (true) {
    const metadata = await stat(candidate);
    if (
      metadata.uid !== 0 ||
      (isGroupOrOtherWritable(metadata.mode) &&
        !isStandardApplicationsDirectory(
          candidate,
          metadata.uid,
          metadata.gid,
          metadata.mode
        )) ||
      (executable
        ? !(metadata.isFile() && hasAnyExecuteBit(metadata.mode))
        : !metadata.isDirectory())
    ) {
      return false;
    }
    executable = false;
    const parent = dirname(candidate);
    if (parent === candidate) return true;
    candidate = parent;
  }
};

export const resolveOmpExecutable = async (
  executable: string
): Promise<string> => {
  const candidates = isAbsolute(executable)
    ? [executable]
    : executable.includes(sep)
      ? []
      : (process.env["PATH"] ?? "")
          .split(":")
          .filter((directory) => isAbsolute(directory))
          .map((directory) => join(directory, executable));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      const canonical = await realpath(candidate);
      if ((await stat(canonical)).isFile()) return canonical;
    } catch {
      // Unusable candidate: continue with the next trusted location.
    }
  }
  throw new OmpConfigurationError("OMP executable is unavailable");
};

const requireMacosSandbox = async (): Promise<void> => {
  try {
    await access(SANDBOX_EXECUTABLE, constants.X_OK);
    if (!(await stat(SANDBOX_EXECUTABLE)).isFile()) {
      throw new Error("not a file");
    }
  } catch {
    throw new OmpConfigurationError("OMP filesystem sandbox is unavailable");
  }
};

// Linux: the seccomp program for this machine's architecture (seccomp.ts).
export const linuxProcessFilter = (): Buffer => {
  try {
    return processFilterFor(process.arch);
  } catch {
    throw new OmpConfigurationError("OMP process filter is unsupported");
  }
};

// The probe's output, or null when it fails. The package targets a library
// without Promise.withResolvers.
const bubblewrapProbe = (
  arguments_: readonly string[],
  processFilter?: Buffer
): Promise<string | null> =>
  new Promise<string | null>((resolveProbe) => {
    const child = execFile(
      BUBBLEWRAP_EXECUTABLE,
      [...arguments_],
      {
        encoding: "utf8",
        env: { NODE_ENV: "production", PATH: "/usr/bin:/bin" },
        timeout: 10_000,
        windowsHide: true,
      },
      (error: Error | null, stdout: string) =>
        resolveProbe(error === null ? stdout : null)
    );
    // execFile opens stdin as a pipe, and the filtered probe reads it there.
    if (processFilter !== undefined) {
      sendProcessFilter(child.stdin as Writable, processFilter);
    }
  });

// bwrap must be root-owned and unwritable by others, must be able to create
// its namespaces here (AppArmor, for example, can forbid that), and its
// process filter must hold: under it this runtime still starts, threads and
// all, but cannot start a process. A filter for the wrong architecture, or one
// that lets this runtime start a process, fails the probe; the system call
// numbers themselves are pinned by seccomp.test.ts. A failed probe fails
// closed before any run starts.
const requireBubblewrap = async (): Promise<void> => {
  if (
    !(await isSecureRootOwnedExecutable(BUBBLEWRAP_EXECUTABLE).catch(
      () => false
    ))
  ) {
    throw new OmpConfigurationError("OMP filesystem sandbox is unavailable");
  }
  if ((await bubblewrapProbe(BUBBLEWRAP_PROBE_ARGUMENTS)) === null) {
    throw new OmpConfigurationError(
      "OMP filesystem sandbox cannot create namespaces"
    );
  }
  if (
    (await bubblewrapProbe(
      bubblewrapFilteredProbeArguments(process.execPath),
      linuxProcessFilter()
    )) !== PROCESS_FILTER_PROBE_OUTPUT
  ) {
    throw new OmpConfigurationError("OMP process filter failed its probe");
  }
};

// macOS uses sandbox-exec and Linux uses bubblewrap; every other platform
// fails closed before any sandboxed process starts.
export const sandboxPlatform = (): "darwin" | "linux" => {
  if (process.platform === "darwin" || process.platform === "linux") {
    return process.platform;
  }
  throw new OmpConfigurationError("OMP filesystem sandbox is unsupported");
};

const requireSandboxBackend = async (): Promise<void> =>
  sandboxPlatform() === "darwin" ? requireMacosSandbox() : requireBubblewrap();

export const DEFAULT_FILESYSTEM_SANDBOX_BACKEND = Object.freeze({
  requireAvailable: requireSandboxBackend,
} satisfies OmpFilesystemSandboxBackend);

// nsenter must be as trustworthy as bwrap; the token file, the gateway and the
// model are checked before every run, so a run never starts without them.
export const DEFAULT_MODEL_RELAY_BACKEND = Object.freeze({
  route: async (gateway) => {
    if (gateway === undefined) {
      throw new OmpConfigurationError("OMP model gateway is not configured");
    }
    const nsenterSecure = await isSecureRootOwnedExecutable(
      NSENTER_EXECUTABLE
    ).catch(() => false);
    if (!nsenterSecure) {
      throw new OmpConfigurationError("OMP model relay is unavailable");
    }
    try {
      const route = Object.freeze({
        gatewayUrl: gateway.url,
        token: await readOmpModelGatewayToken(gateway.tokenFile),
        modelId: gateway.model,
      });
      await requireOmpModelGateway({ route });
      return route;
    } catch (error) {
      throw modelRelayConfigurationError(error);
    }
  },
  open: async (route) => {
    try {
      return await openOmpModelRelay({ route });
    } catch (error) {
      throw modelRelayConfigurationError(error);
    }
  },
} satisfies OmpModelRelayBackend);

export const sandboxLiteral = (value: string): string => {
  if (/[\u0000-\u001F\u007F]/u.test(value)) {
    throw new OmpRequestError("OMP sandbox path contains control characters");
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
};

export const sandboxPathFilters = (
  paths: readonly string[],
  includeSubpaths: boolean
): string => {
  return paths
    .flatMap((path) => {
      const literal = sandboxLiteral(path);
      return includeSubpaths
        ? [`    (literal ${literal})`, `    (subpath ${literal})`]
        : [`    (literal ${literal})`];
    })
    .join("\n");
};

export const sandboxAncestorPathFilters = (
  paths: readonly string[]
): string => {
  const ancestors = new Set<string>();
  for (const path of paths) {
    let ancestor = dirname(path);
    while (true) {
      ancestors.add(ancestor);
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  return sandboxPathFilters([...ancestors].sort(), false);
};

export const sandboxProfileFor = (
  cwd: string,
  sessionDirectory: string,
  executable: string,
  effectKind: OmpEffectKind,
  scopePaths: readonly string[],
  wayfinderTrackerDirectory?: string
): string => {
  const repositoryWrites =
    effectKind === "implement" ? sandboxPathFilters(scopePaths, true) : "";
  const wayfinderTrackerPaths =
    wayfinderTrackerDirectory === undefined ? [] : [wayfinderTrackerDirectory];
  const wayfinderTrackerAccess = sandboxPathFilters(
    wayfinderTrackerPaths,
    true
  );
  const sandboxPaths = [
    ...SANDBOX_SYSTEM_READ_DIRECTORIES,
    ...SANDBOX_SYSTEM_READ_FILES,
    executable,
    cwd,
    ...scopePaths,
    sessionDirectory,
    ...wayfinderTrackerPaths,
  ];
  return [
    "(version 1)",
    "(deny default)",
    "(deny file-read* file-write*",
    sandboxPathFilters(
      SENSITIVE_REPOSITORY_PATHS.map((path) => join(cwd, path)),
      true
    ),
    ")",
    "(allow process-exec",
    `    (literal ${sandboxLiteral(executable)}))`,
    "(allow network-outbound)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata",
    sandboxAncestorPathFilters(sandboxPaths),
    ")",
    "(allow file-read*",
    `    (literal ${sandboxLiteral("/")})`,
    sandboxPathFilters(SANDBOX_SYSTEM_READ_DIRECTORIES, true),
    sandboxPathFilters([executable], false),
    sandboxPathFilters(SANDBOX_SYSTEM_READ_FILES, false),
    sandboxPathFilters([cwd], false),
    sandboxPathFilters(scopePaths, true),
    wayfinderTrackerAccess,
    sandboxPathFilters([sessionDirectory], true),
    ")",
    "(allow file-write*",
    `    (literal ${sandboxLiteral("/dev/null")})`,
    sandboxPathFilters([sessionDirectory], true),
    repositoryWrites,
    wayfinderTrackerAccess,
    ")",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
};
