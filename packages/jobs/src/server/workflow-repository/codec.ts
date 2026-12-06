// What: Canonical workflow JSON, journal/request hashing, hardened redaction and event/snapshot validation.
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts and workflow-repository/*.ts.
import type { WorkflowSnapshotContext } from "../../schema/workflow.ts";
import { boundedInteger } from "./cursors.ts";
import { createHash } from "node:crypto";
import type { JsonValue } from "@darkfactory/db/schema";
import { redact } from "@darkfactory/observability/redaction";
import {
  WORKFLOW_EVENT_VERSION,
  WORKFLOW_MACHINE_ID,
  WORKFLOW_MACHINE_VERSION,
} from "../../schema/workflow.ts";
import { requireHash, requireNonBlank } from "./cursors.ts";
import {
  type AddWorkflowEvidenceInput,
  type AppendWorkflowInput,
  type JsonObject,
  MAX_EVENT_BYTES,
  MAX_REDACTION_DEPTH,
  MAX_SNAPSHOT_BYTES,
  type PersistedWorkflowEvent,
  type PersistedWorkflowSnapshot,
  type ResolvedOptions,
  WorkflowPersistenceInputError,
  type WorkflowRepositoryOptions,
} from "./types.ts";

const canonicalize = (value: unknown, ancestors: Set<object>): JsonValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new WorkflowPersistenceInputError("JSON numbers must be finite");
    }
    return value;
  }
  if (typeof value !== "object" || value === null) {
    throw new WorkflowPersistenceInputError("values must be strict JSON");
  }
  if (ancestors.has(value)) {
    throw new WorkflowPersistenceInputError("JSON values must not be cyclic");
  }

  if (Array.isArray(value)) {
    ancestors.add(value);
    const normalized = value.map((entry) => canonicalize(entry, ancestors));
    ancestors.delete(value);
    return normalized;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new WorkflowPersistenceInputError(
      "JSON objects must be plain objects"
    );
  }
  ancestors.add(value);
  const normalized: Record<string, JsonValue> = {};
  for (const key of Object.keys(value).sort()) {
    normalized[key] = canonicalize(
      (value as Record<string, unknown>)[key],
      ancestors
    );
  }
  ancestors.delete(value);
  return normalized;
};

export const canonicalWorkflowJson = (value: unknown): string => {
  return JSON.stringify(canonicalize(value, new Set()));
};

export const hashWorkflowJournalEntryV1 = (
  input: Readonly<{
    sequence: number;
    previousHash: string;
    event: PersistedWorkflowEvent;
  }>
): string => {
  requireHash(input.previousHash, "previousHash");
  boundedInteger(input.sequence, 1, Number.MAX_SAFE_INTEGER, "sequence");
  return createHash("sha256")
    .update(
      canonicalWorkflowJson({
        machineId: WORKFLOW_MACHINE_ID,
        machineVersion: WORKFLOW_MACHINE_VERSION,
        sequence: input.sequence,
        previousHash: input.previousHash,
        event: input.event,
      })
    )
    .digest("hex");
};

export const byteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

const isJsonObject = (value: JsonValue): value is JsonObject => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const requireBoundedJsonObject = (
  value: unknown,
  maximumBytes: number,
  field: string
): JsonObject => {
  const normalized = canonicalize(value, new Set());
  if (!isJsonObject(normalized)) {
    throw new WorkflowPersistenceInputError(`${field} must be a JSON object`);
  }
  if (byteLength(JSON.stringify(normalized)) > maximumBytes) {
    throw new WorkflowPersistenceInputError(
      `${field} exceeds its storage limit`
    );
  }
  return normalized;
};

const hardenedRedact = (value: JsonValue, maximumBytes: number): JsonValue => {
  return redact(value, {
    maxDepth: MAX_REDACTION_DEPTH,
    maxEntries: maximumBytes,
    maxKeyLength: maximumBytes,
    maxObjectKeys: maximumBytes,
    maxStringLength: maximumBytes,
    maxTotalNodes: maximumBytes,
  }) as JsonValue;
};

export const redactText = (
  value: string,
  maximumBytes: number,
  field: string
): string => {
  if (byteLength(value) < 1 || byteLength(value) > maximumBytes) {
    throw new WorkflowPersistenceInputError(
      `${field} exceeds its storage limit`
    );
  }
  const redacted = hardenedRedact(value, maximumBytes);
  if (typeof redacted !== "string") {
    throw new WorkflowPersistenceInputError(`${field} must be text`);
  }
  if (byteLength(redacted) < 1 || byteLength(redacted) > maximumBytes) {
    throw new WorkflowPersistenceInputError(
      `${field} exceeds its storage limit`
    );
  }
  return redacted;
};

export const redactBoundedObject = (
  value: unknown,
  maximumBytes: number,
  field: string
): JsonObject => {
  const normalized = requireBoundedJsonObject(value, maximumBytes, field);
  return requireBoundedJsonObject(
    hardenedRedact(normalized, maximumBytes),
    maximumBytes,
    field
  );
};

export const requireSafeBoundedObject = (
  value: unknown,
  maximumBytes: number,
  field: string
): JsonObject => {
  const normalized = requireBoundedJsonObject(value, maximumBytes, field);
  const redacted = redactBoundedObject(normalized, maximumBytes, field);
  if (canonicalWorkflowJson(redacted) !== canonicalWorkflowJson(normalized)) {
    throw new WorkflowPersistenceInputError(
      `${field} contains sensitive or unsafe persistence data`
    );
  }
  return normalized;
};

export const validateEvent = (event: PersistedWorkflowEvent): JsonObject => {
  requireNonBlank(event.type, "event.type");
  requireNonBlank(event.eventId, "event.eventId");
  if (event.eventVersion !== WORKFLOW_EVENT_VERSION) {
    throw new WorkflowPersistenceInputError("event.eventVersion must be 1");
  }
  if (event.machineVersion !== WORKFLOW_MACHINE_VERSION) {
    throw new WorkflowPersistenceInputError("event.machineVersion must be 1");
  }
  if (!Number.isFinite(Date.parse(event.occurredAt))) {
    throw new WorkflowPersistenceInputError(
      "event.occurredAt must be an ISO timestamp"
    );
  }
  return requireSafeBoundedObject(event, MAX_EVENT_BYTES, "event");
};

export const validateSnapshot = (
  snapshot: PersistedWorkflowSnapshot,
  expectedSequence: number,
  expectedHash: string
): WorkflowSnapshotContext => {
  if (
    snapshot.machineId !== WORKFLOW_MACHINE_ID ||
    snapshot.machineVersion !== WORKFLOW_MACHINE_VERSION
  ) {
    throw new WorkflowPersistenceInputError(
      "snapshot machine identity is unsupported"
    );
  }
  if (
    snapshot.sequence !== expectedSequence ||
    snapshot.journalHeadHash !== expectedHash
  ) {
    throw new WorkflowPersistenceInputError(
      "snapshot must bind the appended journal head"
    );
  }
  const effectHash = snapshot.effectHash ?? null;
  const effectScope = snapshot.effectScope ?? null;
  if ((effectHash === null) !== (effectScope === null)) {
    throw new WorkflowPersistenceInputError(
      "snapshot effect hash and scope must be paired"
    );
  }
  if (effectHash !== null) requireHash(effectHash, "snapshot.effectHash");
  if (effectScope !== null)
    requireNonBlank(effectScope, "snapshot.effectScope");
  return requireSafeBoundedObject(
    snapshot.context,
    MAX_SNAPSHOT_BYTES,
    "snapshot.context"
  ) as WorkflowSnapshotContext;
};

export const resolveOptions = (
  options: WorkflowRepositoryOptions
): ResolvedOptions => ({
  now: options.now ?? (() => new Date()),
  generateId: options.generateId ?? (() => crypto.randomUUID()),
});

export const hashWorkflowEffectRequest = (
  input: Readonly<{
    handler: string;
    idempotencyKey: string;
    eventType: string;
    runId: string;
    payload: JsonObject;
    availableAt: string | null;
  }>
): string => {
  return createHash("sha256")
    .update(
      canonicalWorkflowJson({
        handler: input.handler,
        idempotencyKey: input.idempotencyKey,
        eventType: input.eventType,
        aggregateType: "workflow_run",
        aggregateId: input.runId,
        payload: input.payload,
        availableAt: input.availableAt,
      })
    )
    .digest("hex");
};

export const hashWorkflowAppendRequest = (
  input: AppendWorkflowInput,
  event: JsonObject
): string => {
  const requestedEffects = input.effects ?? [];
  for (const effect of requestedEffects) {
    requireNonBlank(effect.handler, "effect.handler");
    requireNonBlank(effect.idempotencyKey, "effect.idempotencyKey");
    requireNonBlank(effect.eventType, "effect.eventType");
    if (effect.availableAt !== undefined) {
      if (!(effect.availableAt instanceof Date)) {
        throw new WorkflowPersistenceInputError(
          "effect.availableAt must be a valid date"
        );
      }
      if (!Number.isFinite(effect.availableAt.getTime())) {
        throw new WorkflowPersistenceInputError(
          "effect.availableAt must be a valid date"
        );
      }
    }
  }
  const effects = requestedEffects.map((effect) => {
    return {
      id: effect.id ?? null,
      handler: effect.handler,
      idempotencyKey: effect.idempotencyKey,
      eventType: effect.eventType,
      payload: effect.payload,
      availableAt: effect.availableAt?.toISOString() ?? null,
    };
  });
  return createHash("sha256")
    .update(
      canonicalWorkflowJson({
        runId: input.runId,
        ownerId: input.ownerId,
        expectedSequence: input.expectedSequence,
        expectedHeadHash: input.expectedHeadHash,
        event,
        snapshot: {
          machineId: input.snapshot.machineId,
          machineVersion: input.snapshot.machineVersion,
          state: input.snapshot.state,
          context: input.snapshot.context,
          journalHeadHash: input.snapshot.journalHeadHash,
          effectHash: input.snapshot.effectHash ?? null,
          effectScope: input.snapshot.effectScope ?? null,
        },
        effects,
      })
    )
    .digest("hex");
};

export const hashWorkflowEvidenceRequest = (
  input: AddWorkflowEvidenceInput
): Readonly<{
  kind: string;
  normalizedRawSummary: string;
  requestHash: string;
}> => {
  const kind = input.kind.trim();
  const normalizedRawSummary = input.summary.trim();
  return Object.freeze({
    kind,
    normalizedRawSummary,
    requestHash: createHash("sha256")
      .update(
        canonicalWorkflowJson({
          ownerId: input.ownerId,
          runId: input.runId,
          kind,
          summary: normalizedRawSummary,
          data: input.data,
        })
      )
      .digest("hex"),
  });
};
