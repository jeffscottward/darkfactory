// What: Sandboxed OMP and Git command builders, executable verification and repository config overrides.
// Used by: packages/jobs/src/server/omp/worktree.ts, omp/retained-cleanup.ts, omp/execute.ts.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import {
  BUBBLEWRAP_EXECUTABLE,
  bubblewrapGitArguments,
  bubblewrapOmpArguments,
} from "../sandbox/bubblewrap.ts";
import {
  OMP_MODEL_RELAY_EXTRA_STDIO,
  OMP_MODEL_RELAY_SANDBOX_ARGUMENTS,
} from "../sandbox/model-relay.ts";
import {
  processFilterArguments,
  sendProcessFilter,
} from "../sandbox/seccomp.ts";
import {
  DEFAULT_APPLE_DEVELOPER_DIRECTORIES,
  GIT_SAFE_CONFIG_ARGUMENTS,
  type GitExecutionOptions,
  type GitOperationBoundary,
  LINUX_GIT_EXECUTABLE,
  MAX_GIT_OUTPUT_BYTES,
  OMP_WORKTREES_DIRECTORY,
  OmpConfigurationError,
  type OmpEffectKind,
  OmpRequestError,
  pathExists,
  SANDBOX_EXECUTABLE,
  SANDBOX_SYSTEM_READ_DIRECTORIES,
  SANDBOX_SYSTEM_READ_FILES,
  XCODE_SELECT_LINK,
} from "./constants-and-types.ts";
import { isContainedPath } from "./paths.ts";
import { terminateOwnedProcessTree } from "./process.ts";
import {
  linuxProcessFilter,
  sandboxAncestorPathFilters,
  sandboxLiteral,
  sandboxPathFilters,
  sandboxPlatform,
  sandboxProfileFor,
  isApprovedAppleDeveloperDirectory,
  isSecureRootOwnedExecutable,
} from "./sandbox-profiles.ts";

const resolveGitExecutable = async (): Promise<string> => {
  if (sandboxPlatform() === "linux") {
    if (
      await isSecureRootOwnedExecutable(LINUX_GIT_EXECUTABLE).catch(() => false)
    ) {
      return LINUX_GIT_EXECUTABLE;
    }
    throw new OmpConfigurationError("OMP git executable is unavailable");
  }
  const candidates = [...DEFAULT_APPLE_DEVELOPER_DIRECTORIES];
  try {
    candidates.unshift(await realpath(XCODE_SELECT_LINK));
  } catch {
    void 0;
  }
  for (const candidate of [...new Set(candidates)]) {
    try {
      const developerDirectory = await realpath(candidate);
      if (!isApprovedAppleDeveloperDirectory(developerDirectory)) continue;
      const gitExecutable = await realpath(
        join(developerDirectory, "usr", "bin", "git")
      );
      if (!isContainedPath(developerDirectory, gitExecutable)) continue;
      await access(gitExecutable, constants.X_OK);
      if (await isSecureRootOwnedExecutable(gitExecutable)) {
        return gitExecutable;
      }
    } catch {
      // Unusable candidate: continue with the next trusted location.
    }
  }
  throw new OmpConfigurationError("OMP git executable is unavailable");
};

const gitSandboxProfileFor = (
  boundary: GitOperationBoundary,
  gitExecutable: string,
  allowFork: boolean
): string => {
  const developerDirectory = dirname(dirname(dirname(gitExecutable)));
  const sandboxPaths = [
    ...SANDBOX_SYSTEM_READ_DIRECTORIES,
    ...SANDBOX_SYSTEM_READ_FILES,
    gitExecutable,
    developerDirectory,
    ...boundary.readablePaths,
    ...boundary.writablePaths,
  ];
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec",
    `    (literal ${sandboxLiteral(gitExecutable)}))`,
    ...(allowFork ? ["(allow process-fork)"] : []),
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata",
    sandboxAncestorPathFilters(sandboxPaths),
    ")",
    "(allow file-read*",
    `    (literal ${sandboxLiteral("/")})`,
    sandboxPathFilters(SANDBOX_SYSTEM_READ_DIRECTORIES, true),
    sandboxPathFilters([gitExecutable], false),
    sandboxPathFilters([developerDirectory], true),
    sandboxPathFilters(SANDBOX_SYSTEM_READ_FILES, false),
    sandboxPathFilters(boundary.readablePaths, true),
    ")",
    "(allow file-write*",
    `    (literal ${sandboxLiteral("/dev/null")})`,
    sandboxPathFilters(boundary.writablePaths, true),
    ")",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
};

export type SandboxedCommand = Readonly<{
  executable: string;
  arguments: readonly string[];
  // Linux: the seccomp program for the descriptor that `arguments` names.
  processFilter?: Buffer;
}>;

// git reads its process filter on stdin, which bwrap closes after reading;
// git itself reopens a closed stdin on /dev/null, which its sandbox binds.
const GIT_PROCESS_FILTER_FD = 0;
// The OMP agent reads its process filter on the pipe after the relay's.
const OMP_PROCESS_FILTER_FD = 3 + OMP_MODEL_RELAY_EXTRA_STDIO;

const gitSandboxCommand = async (
  boundary: GitOperationBoundary,
  gitExecutable: string,
  allowFork: boolean,
  cwd: string,
  gitArguments: readonly string[]
): Promise<SandboxedCommand> => {
  if (sandboxPlatform() === "darwin") {
    return {
      executable: SANDBOX_EXECUTABLE,
      arguments: [
        "-p",
        gitSandboxProfileFor(boundary, gitExecutable, allowFork),
        gitExecutable,
        ...gitArguments,
      ],
    };
  }
  // Like the macOS profile, git starts processes only where it must (`worktree
  // add` runs git itself); every other operation runs under the process filter.
  return {
    executable: BUBBLEWRAP_EXECUTABLE,
    arguments: [
      ...(await bubblewrapGitArguments({
        cwd,
        gitExecutable,
        readablePaths: boundary.readablePaths,
        writablePaths: boundary.writablePaths,
      })),
      ...(allowFork ? [] : processFilterArguments(GIT_PROCESS_FILTER_FD)),
      "--",
      gitExecutable,
      ...gitArguments,
    ],
    ...(allowFork ? {} : { processFilter: linuxProcessFilter() }),
  };
};

export const ompSandboxCommand = async (
  input: Readonly<{
    cwd: string;
    sessionDirectory: string;
    executable: string;
    effectKind: OmpEffectKind;
    scopePaths: readonly string[];
    wayfinderTrackerDirectory: string | undefined;
    ompArguments: readonly string[];
  }>
): Promise<SandboxedCommand> => {
  if (sandboxPlatform() === "darwin") {
    return {
      executable: SANDBOX_EXECUTABLE,
      arguments: [
        "-p",
        sandboxProfileFor(
          input.cwd,
          input.sessionDirectory,
          input.executable,
          input.effectKind,
          input.scopePaths,
          input.wayfinderTrackerDirectory
        ),
        input.executable,
        ...input.ompArguments,
      ],
    };
  }
  const writableScopes = input.effectKind === "implement";
  // A bind needs an existing source, so Linux cannot grant a scope path that
  // the run itself would create (macOS matches paths by name instead).
  for (const scopePath of writableScopes ? input.scopePaths : []) {
    if (!(await pathExists(scopePath))) {
      throw new OmpRequestError("OMP implementation scope must exist on Linux");
    }
  }
  return {
    executable: BUBBLEWRAP_EXECUTABLE,
    arguments: [
      ...(await bubblewrapOmpArguments({
        cwd: input.cwd,
        sessionDirectory: input.sessionDirectory,
        executable: input.executable,
        scopePaths: input.scopePaths,
        writableScopes,
        wayfinderTrackerDirectory: input.wayfinderTrackerDirectory,
      })),
      // bwrap waits for the model relay (fd 4) and reports its PID (fd 3).
      ...OMP_MODEL_RELAY_SANDBOX_ARGUMENTS,
      // Like the macOS profile, the agent cannot start other processes.
      ...processFilterArguments(OMP_PROCESS_FILTER_FD),
      "--",
      input.executable,
      ...input.ompArguments,
    ],
    processFilter: linuxProcessFilter(),
  };
};

export const runGit = async (
  arguments_: readonly string[],
  cwd: string,
  boundary: GitOperationBoundary,
  repositoryConfigOverrides: readonly string[] = [],
  execution: GitExecutionOptions = {}
): Promise<string> => {
  const gitExecutable = await resolveGitExecutable();
  const command = await gitSandboxCommand(
    boundary,
    gitExecutable,
    execution.allowFork ?? false,
    cwd,
    [...GIT_SAFE_CONFIG_ARGUMENTS, ...repositoryConfigOverrides, ...arguments_]
  );
  return new Promise((resolveGit, rejectGit) => {
    const remaining =
      execution.deadlineAtMs === undefined
        ? 30_000
        : execution.deadlineAtMs - Date.now();
    if (execution.signal?.aborted || remaining <= 0) {
      rejectGit(new OmpRequestError("OMP git workspace operation aborted"));
      return;
    }
    const operationTimeoutMs = Math.min(30_000, remaining);
    const gitOptions = {
      cwd,
      detached: true,
      encoding: "utf8",
      env: {
        NODE_ENV: "production",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        HOME: OMP_WORKTREES_DIRECTORY,
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
      },
      killSignal: "SIGTERM",
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      shell: false,
      ...(execution.signal === undefined ? {} : { signal: execution.signal }),
      timeout: operationTimeoutMs,
      windowsHide: true,
    } as const;
    const child = execFile(
      command.executable,
      [...command.arguments],
      gitOptions,
      (error, stdout) => {
        if (error !== null) {
          if (child === undefined) {
            rejectGit(
              new OmpRequestError("OMP git workspace operation failed")
            );
            return;
          }
          void terminateOwnedProcessTree(
            child,
            Math.max(1, Math.min(1000, operationTimeoutMs))
          ).then(
            () =>
              rejectGit(
                new OmpRequestError("OMP git workspace operation failed")
              ),
            rejectGit
          );
          return;
        }
        return resolveGit(String(stdout).trim());
      }
    );
    // execFile opens stdin as a pipe; bwrap reads the filter there first.
    if (command.processFilter !== undefined) {
      sendProcessFilter(child.stdin as Writable, command.processFilter);
    }
    return child;
  });
};

export const repositoryProgramConfigOverrides = async (
  cwd: string,
  boundary: GitOperationBoundary,
  execution: GitExecutionOptions = {}
): Promise<readonly string[]> => {
  const names = (
    await runGit(
      ["config", "--local", "--name-only", "--list"],
      cwd,
      boundary,
      [],
      execution
    )
  )
    .split("\n")
    .filter((name) => name.length > 0);
  const overrides: string[] = [];
  for (const name of names) {
    if (
      name.startsWith("filter.") &&
      /\.(clean|smudge|process|required)$/u.test(name)
    ) {
      if (
        !/^filter\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(clean|smudge|process|required)$/u.test(
          name
        )
      ) {
        throw new OmpRequestError(
          "OMP repository filter configuration is invalid"
        );
      }
      overrides.push(
        "-c",
        `${name}=${name.endsWith(".required") ? "false" : ""}`
      );
    } else if (
      name.startsWith("diff.") &&
      /\.(command|textconv|trustExitCode)$/u.test(name)
    ) {
      if (
        !/^diff\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(command|textconv|trustExitCode)$/u.test(
          name
        )
      ) {
        throw new OmpRequestError(
          "OMP repository diff configuration is invalid"
        );
      }
      overrides.push(
        "-c",
        `${name}=${name.endsWith(".trustExitCode") ? "false" : ""}`
      );
    }
  }
  return Object.freeze(overrides);
};
