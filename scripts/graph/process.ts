// What: Bounded Graphify child process runner and allowlisted environment builder.
// Used by: scripts/graph/system.ts.
import { execFile } from "node:child_process";
import type { GraphProcess } from "./graph.ts";

const MAX_OUTPUT_BYTES = 1_048_576;

const ALLOWED_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
] as const;
export const graphProcessEnvironment = (
  additions: Readonly<Record<string, string>> = {}
): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ALLOWED_ENV)
    if (process.env[name]) environment[name] = process.env[name];
  if (additions["GRAPHIFY_QUERY_LOG_DISABLE"] === "1") {
    environment["GRAPHIFY_QUERY_LOG_DISABLE"] = "1";
  }
  if (additions["PYTHONHASHSEED"] === "0") environment["PYTHONHASHSEED"] = "0";
  if (additions["GRAPHIFY_MAX_WORKERS"] === "1")
    environment["GRAPHIFY_MAX_WORKERS"] = "1";
  return environment;
};

export const nodeGraphProcess: GraphProcess = Object.freeze({
  run: (command, arguments_, options = {}) =>
    new Promise((settle) => {
      return execFile(
        command,
        [...arguments_],
        {
          encoding: "utf8",
          env: graphProcessEnvironment(options.environment),
          maxBuffer: options.maxOutputBytes ?? MAX_OUTPUT_BYTES,
          timeout: options.timeoutMs ?? 120_000,
          windowsHide: true,
        },
        (error, stdout, stderr) =>
          settle(
            Object.freeze({
              exitCode:
                typeof error?.code === "number" ? error.code : error ? 1 : 0,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
            })
          )
      );
    }),
});
