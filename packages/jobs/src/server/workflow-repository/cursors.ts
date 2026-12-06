// What: Bounded input validation, base64url cursor encoding/decoding and record pagination.
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts and workflow-repository/*.ts.
import { WORKFLOW_STATES, type WorkflowState } from "../../schema/workflow.ts";
import { isWorkflowError } from "../shared/workflow-error.ts";
import { WorkflowProjectionIntegrityError } from "./types.ts";
import {
  HASH_PATTERN,
  WorkflowPersistenceInputError,
  type WorkflowRecordPage,
  type WorkflowRunsCursorKey,
} from "./types.ts";

export const requireNonBlank = (value: string, field: string): void => {
  if (value.trim().length === 0) {
    throw new WorkflowPersistenceInputError(`${field} must not be blank`);
  }
};

export const requireHash = (value: string, field: string): void => {
  if (!HASH_PATTERN.test(value)) {
    throw new WorkflowPersistenceInputError(
      `${field} must be a lowercase SHA-256 hash`
    );
  }
};

export const boundedInteger = (
  value: number,
  minimum: number,
  maximum: number,
  field: string
): number => {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new WorkflowPersistenceInputError(
      `${field} must be an integer between ${minimum} and ${maximum}`
    );
  }
  return value;
};

export const databaseNonNegativeInteger = (
  value: unknown,
  integrityMessage: string
): number => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^(?:0|[1-9]\d*)$/u.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new WorkflowProjectionIntegrityError(integrityMessage);
  }
  return parsed;
};

const toBase64Url = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
};

const fromBase64Url = (value: string): string => {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  const standard = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(binary, (character) => character.charCodeAt(0))
    );
  } catch {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
};

export const encodeWorkflowRunsCursor = (
  key: WorkflowRunsCursorKey
): string => {
  requireNonBlank(key.id, "cursor.id");
  if (
    !Number.isFinite(key.updatedAt.getTime()) ||
    (key.state !== undefined &&
      !(WORKFLOW_STATES as readonly string[]).includes(key.state))
  ) {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  const encoded = toBase64Url(
    JSON.stringify({
      v: 1,
      updatedAt: key.updatedAt.toISOString(),
      id: key.id,
      state: key.state ?? null,
    })
  );
  if (encoded.length > 256) {
    throw new WorkflowPersistenceInputError("workflow run cursor is too long");
  }
  return encoded;
};

export const decodeWorkflowRunsCursor = (
  cursor: string
): WorkflowRunsCursorKey => {
  requireNonBlank(cursor, "cursor");
  if (cursor.length > 256) {
    throw new WorkflowPersistenceInputError("workflow run cursor is too long");
  }
  let value: unknown;
  try {
    value = JSON.parse(fromBase64Url(cursor));
  } catch (error) {
    if (isWorkflowError(error, "PERSISTENCE_INPUT")) throw error;
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !== "id,state,updatedAt,v" ||
    record["v"] !== 1 ||
    typeof record["id"] !== "string" ||
    record["id"].trim().length === 0 ||
    typeof record["updatedAt"] !== "string" ||
    !(
      record["state"] === null ||
      (WORKFLOW_STATES as readonly unknown[]).includes(record["state"])
    )
  ) {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  const updatedAt = new Date(record["updatedAt"]);
  if (
    !Number.isFinite(updatedAt.getTime()) ||
    updatedAt.toISOString() !== record["updatedAt"]
  ) {
    throw new WorkflowPersistenceInputError("workflow run cursor is invalid");
  }
  return {
    id: record["id"],
    updatedAt,
    ...(record["state"] === null
      ? {}
      : { state: record["state"] as WorkflowState }),
  };
};

export type WorkflowRecordCursorKind = "evidence" | "message";

export type WorkflowRecordCursorKey = Readonly<{
  kind: WorkflowRecordCursorKind;
  runId: string;
  id: string;
  createdAt: Date;
}>;

const encodeWorkflowRecordCursor = (key: WorkflowRecordCursorKey): string => {
  const encoded = toBase64Url(
    JSON.stringify({
      v: 1,
      kind: key.kind,
      runId: key.runId,
      createdAt: key.createdAt.toISOString(),
      id: key.id,
    })
  );
  if (encoded.length > 256) {
    throw new WorkflowPersistenceInputError(
      "workflow record cursor is too long"
    );
  }
  return encoded;
};

export const decodeWorkflowRecordCursor = (
  cursor: string
): WorkflowRecordCursorKey => {
  requireNonBlank(cursor, "cursor");
  if (cursor.length > 256) {
    throw new WorkflowPersistenceInputError(
      "workflow record cursor is too long"
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(fromBase64Url(cursor));
  } catch {
    throw new WorkflowPersistenceInputError(
      "workflow record cursor is invalid"
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkflowPersistenceInputError(
      "workflow record cursor is invalid"
    );
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !== "createdAt,id,kind,runId,v" ||
    record["v"] !== 1 ||
    !(record["kind"] === "evidence" || record["kind"] === "message") ||
    typeof record["runId"] !== "string" ||
    record["runId"].trim().length === 0 ||
    typeof record["id"] !== "string" ||
    record["id"].trim().length === 0 ||
    typeof record["createdAt"] !== "string"
  ) {
    throw new WorkflowPersistenceInputError(
      "workflow record cursor is invalid"
    );
  }
  const createdAt = new Date(record["createdAt"]);
  if (
    !Number.isFinite(createdAt.getTime()) ||
    createdAt.toISOString() !== record["createdAt"]
  ) {
    throw new WorkflowPersistenceInputError(
      "workflow record cursor is invalid"
    );
  }
  return {
    kind: record["kind"],
    runId: record["runId"],
    id: record["id"],
    createdAt,
  };
};

export const recordPage = <
  Item extends Readonly<{ id: string; createdAt: Date }>,
>(
  rows: readonly Item[],
  limit: number,
  kind: WorkflowRecordCursorKind,
  runId: string
): WorkflowRecordPage<Item> => {
  const items = Object.freeze(rows.slice(0, limit));
  const last = items.at(-1);
  return Object.freeze({
    items,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeWorkflowRecordCursor({
            kind,
            runId,
            id: last.id,
            createdAt: last.createdAt,
          })
        : null,
  });
};
