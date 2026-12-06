// What: Child environment filtering, secret redaction and bounded UTF-8 output sanitization for OMP.
// Used by: packages/jobs/src/server/omp/omp.ts, omp/wayfinder-tracker.ts, omp/verifier.ts, omp/execute.ts.
import {
  MAX_OMP_REDACTIONS,
  type OmpCommand,
  type OmpExecutionResult,
  OmpRequestError,
  type OmpSanitizedOutput,
} from "./constants-and-types.ts";

const OMP_NONSECRET_ENVIRONMENT_NAMES = Object.freeze([
  "PATH",
  "OMP_MODEL",
  "OMP_PROVIDER",
  "AZURE_OPENAI_ENDPOINT",
  "AWS_REGION",
] as const);
const OMP_SECRET_ENVIRONMENT_NAMES = Object.freeze([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const);

export const captureInheritedOmpEnvironment = (): Readonly<
  Partial<NodeJS.ProcessEnv>
> => {
  const environment: Partial<NodeJS.ProcessEnv> = {};
  for (const name of [
    ...OMP_NONSECRET_ENVIRONMENT_NAMES,
    ...OMP_SECRET_ENVIRONMENT_NAMES,
  ]) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return Object.freeze(environment);
};

export const environmentForOmp = (
  sessionDirectory: string,
  inheritedEnvironment: Readonly<Partial<NodeJS.ProcessEnv>>
): NodeJS.ProcessEnv => ({
  NODE_ENV: "production",
  NO_COLOR: "1",
  HOME: sessionDirectory,
  OMP_HOME: sessionDirectory,
  PI_CODING_AGENT_DIR: sessionDirectory,
  XDG_CONFIG_HOME: sessionDirectory,
  XDG_CACHE_HOME: sessionDirectory,
  XDG_DATA_HOME: sessionDirectory,
  TMPDIR: sessionDirectory,
  ...inheritedEnvironment,
});

export const effectiveOmpRedactions = (
  explicitRedactions: readonly string[],
  environment: Readonly<
    Partial<NodeJS.ProcessEnv>
  > = captureInheritedOmpEnvironment()
): readonly string[] =>
  Object.freeze([
    ...new Set([
      ...explicitRedactions,
      ...OMP_SECRET_ENVIRONMENT_NAMES.map((name) => environment[name]).filter(
        (value): value is string => value !== undefined && value.length > 0
      ),
    ]),
  ]);

export const validateRedactions = (redactions: readonly string[]): void => {
  if (redactions.length > MAX_OMP_REDACTIONS) {
    throw new OmpRequestError("Too many redaction values");
  }
  for (const redaction of redactions) {
    if (redaction.length === 0 || Buffer.byteLength(redaction) > 4096) {
      throw new OmpRequestError("Redaction values must be 1-4096 UTF-8 bytes");
    }
  }
};

export const redactOmpOutput = (
  value: string,
  explicitRedactions: readonly string[] = []
): Readonly<{ value: string; redacted: boolean }> => {
  let sanitized = value;
  for (const redaction of explicitRedactions) {
    sanitized = sanitized.split(redaction).join("[REDACTED]");
  }

  sanitized = sanitized
    .replace(/\bBearer\s+[^\s"'`]+/giu, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|token|secret|password)(\s*[:=]\s*)[^\s,;]+/giu,
      "$1$2[REDACTED]"
    )
    .replace(/op:\/\/[^\s"'`]+/giu, "[REDACTED]");

  return Object.freeze({ value: sanitized, redacted: sanitized !== value });
};

export const redactEffectiveOmpOutput = (
  value: string,
  explicitRedactions: readonly string[] = []
): Readonly<{ value: string; redacted: boolean }> => {
  return redactOmpOutput(value, effectiveOmpRedactions(explicitRedactions));
};

export const truncateOmpUtf8 = (
  value: string,
  maximumBytes: number
): Readonly<{ value: string; bytes: number; truncated: boolean }> => {
  const buffer = Buffer.from(value);
  if (buffer.byteLength <= maximumBytes) {
    return Object.freeze({ value, bytes: buffer.byteLength, truncated: false });
  }
  const truncated = buffer
    .subarray(0, maximumBytes)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
  return Object.freeze({
    value: truncated,
    bytes: Buffer.byteLength(truncated),
    truncated: true,
  });
};

export const sanitizeOutput = (
  stdout: string | Buffer | null | undefined,
  stderr: string | Buffer | null | undefined,
  explicitRedactions: readonly string[],
  maximumBytes: number,
  forceTruncated = false
): OmpSanitizedOutput => {
  const redactedStdout = redactOmpOutput(
    String(stdout ?? ""),
    explicitRedactions
  );
  const redactedStderr = redactOmpOutput(
    String(stderr ?? ""),
    explicitRedactions
  );
  const boundedStdout = truncateOmpUtf8(redactedStdout.value, maximumBytes);
  const remainingBytes = Math.max(0, maximumBytes - boundedStdout.bytes);
  const boundedStderr = truncateOmpUtf8(redactedStderr.value, remainingBytes);
  return Object.freeze({
    stdout: boundedStdout.value,
    stderr: boundedStderr.value,
    stdoutBytes: boundedStdout.bytes,
    stderrBytes: boundedStderr.bytes,
    truncated:
      forceTruncated || boundedStdout.truncated || boundedStderr.truncated,
    redacted: redactedStdout.redacted || redactedStderr.redacted,
  });
};

export const abortedResult = (command: OmpCommand): OmpExecutionResult =>
  Object.freeze({
    command,
    status: "aborted",
    exitCode: null,
    signal: null,
    durationMs: 0,
    output: Object.freeze({
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: false,
      redacted: false,
    }),
    change: null,
    verification: null,
    implementationArtifact: null,
  });
