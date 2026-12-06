// What: Shared dependency resolution, error mapping and strict JSON metadata validation for repositories.
// Used by: packages/db/src/server/*-repository.ts.
import type { FeatureItemMetadata, JsonValue } from "../schema/index.ts";
import {
  DatabaseConflictError,
  DatabasePersistenceError,
  InvalidRepositoryInputError,
} from "./repository-errors.ts";
import { required } from "./required.ts";

const FEATURE_METADATA_LIMIT_BYTES = 16 * 1024;

export const nextOptimisticVersion = (
  candidate: Date,
  expected: Date
): Date => {
  return new Date(Math.max(candidate.getTime(), expected.getTime() + 1));
};

export type RepositoryDependencies = Readonly<{
  now?: () => Date;
  generateId?: () => string;
}>;

export type ResolvedRepositoryDependencies = Readonly<{
  now: () => Date;
  generateId: () => string;
}>;

export const resolveDependencies = (
  dependencies: RepositoryDependencies = {}
): ResolvedRepositoryDependencies => ({
  now: dependencies.now ?? (() => new Date()),
  generateId: dependencies.generateId ?? (() => crypto.randomUUID()),
});

const databaseErrorDetails = (
  error: unknown
): Readonly<{ code?: unknown; constraint?: unknown }> => {
  const visited = new Set<object>();
  let current = error;

  while (typeof current === "object" && current !== null) {
    if (visited.has(current)) break;
    visited.add(current);

    const candidate = current as {
      cause?: unknown;
      code?: unknown;
      constraint?: unknown;
    };
    if (typeof candidate.code === "string") {
      return {
        code: candidate.code,
        constraint: candidate.constraint,
      };
    }
    current = candidate.cause;
  }

  return {};
};

const isUniqueViolation = (error: unknown): boolean => {
  return databaseErrorDetails(error).code === "23505";
};

export const mapConflict = (error: unknown, entity: string): never => {
  if (isUniqueViolation(error)) throw new DatabaseConflictError(entity);
  throw error;
};

export const mapFeatureMutationError = (error: unknown): never => {
  const details = databaseErrorDetails(error);
  if (details.code === "23505" && details.constraint === "feature_items_pkey") {
    throw new DatabaseConflictError("feature item");
  }
  if (
    details.code === "23514" &&
    details.constraint === "feature_items_metadata_check"
  ) {
    throw new InvalidRepositoryInputError("metadata must not exceed 16 KiB");
  }
  if (typeof details.code === "string") {
    throw new DatabasePersistenceError("feature item mutation");
  }
  throw error;
};

export const requireNonBlank = (value: string, field: string): void => {
  if (value.trim().length === 0) {
    throw new InvalidRepositoryInputError(`${field} must not be blank`);
  }
};

const invalidJsonMetadata = (): never => {
  throw new InvalidRepositoryInputError(
    "metadata must contain only strict JSON values"
  );
};

const readEnumerableValue = (target: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    !descriptor.enumerable
  ) {
    return invalidJsonMetadata();
  }
  return descriptor.value;
};

const normalizeJsonArray = (
  value: readonly unknown[],
  ancestors: Set<object>
): JsonValue[] => {
  const keys = Reflect.ownKeys(value).filter((key) => key !== "length");
  if (
    keys.length !== value.length ||
    keys.some((key, index) => key !== String(index))
  ) {
    return invalidJsonMetadata();
  }

  ancestors.add(value);
  const normalized: JsonValue[] = [];
  for (let index = 0; index < value.length; index += 1) {
    normalized.push(
      normalizeJsonValue(readEnumerableValue(value, String(index)), ancestors)
    );
  }
  ancestors.delete(value);
  return normalized;
};

const normalizeJsonObject = (
  value: object,
  ancestors: Set<object>
): Record<string, JsonValue> => {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return invalidJsonMetadata();
  }
  if (Object.hasOwn(value, "toJSON")) {
    return invalidJsonMetadata();
  }

  ancestors.add(value);
  const normalized: Record<string, JsonValue> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (
      typeof key !== "string" ||
      key === "__proto__" ||
      key === "prototype" ||
      key === "constructor"
    ) {
      return invalidJsonMetadata();
    }
    normalized[key] = normalizeJsonValue(
      readEnumerableValue(value, key),
      ancestors
    );
  }
  ancestors.delete(value);
  return normalized;
};

const normalizeJsonValue = (
  value: unknown,
  ancestors: Set<object>
): JsonValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return invalidJsonMetadata();
    return value;
  }
  if (typeof value !== "object") return invalidJsonMetadata();
  if (ancestors.has(value)) return invalidJsonMetadata();
  if (Array.isArray(value)) return normalizeJsonArray(value, ancestors);
  return normalizeJsonObject(value, ancestors);
};

const jsonbNumberText = (value: number): string => {
  const source = String(value);
  if (!(source.includes("e") || source.includes("E"))) return source;

  const match = required(
    /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(source),
    "exponent notation"
  );
  const sign = required(match[1], "exponent sign");
  const whole = required(match[2], "exponent mantissa");
  const fraction = match[3] ?? "";
  const exponent = Number(match[4]);
  const digits = whole + fraction;
  const decimalIndex = whole.length + exponent;

  if (decimalIndex <= 0) {
    return `${sign}0.${"0".repeat(-decimalIndex)}${digits}`;
  }
  return `${sign}${digits}${"0".repeat(decimalIndex - digits.length)}`;
};

const jsonbText = (value: JsonValue): string => {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return jsonbNumberText(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => jsonbText(entry)).join(", ")}]`;
  }

  return `{${Object.entries(value)
    .map(([key, entry]) => `${JSON.stringify(key)}: ${jsonbText(entry)}`)
    .join(", ")}}`;
};

export const validateFeatureMetadata = (
  metadata: unknown
): FeatureItemMetadata => {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    throw new InvalidRepositoryInputError("metadata must be a JSON object");
  }

  let normalized: JsonValue;
  try {
    normalized = normalizeJsonValue(metadata, new Set());
  } catch (error) {
    if (error instanceof InvalidRepositoryInputError) throw error;
    return invalidJsonMetadata();
  }

  const serialized = jsonbText(normalized);
  if (
    new TextEncoder().encode(serialized).byteLength >
    FEATURE_METADATA_LIMIT_BYTES
  ) {
    throw new InvalidRepositoryInputError("metadata must not exceed 16 KiB");
  }
  return normalized as FeatureItemMetadata;
};
