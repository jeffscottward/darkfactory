import { describe, expect, it } from "vitest";

import {
  assertWorkflowSnapshotV1,
  canonicalJsonV1,
  createInitialWorkflowSnapshotV1,
  createWorkflowApprovalBindingV1,
  MAX_WORKFLOW_STAGE_ATTEMPTS_V1,
  replayWorkflowV1,
  sha256Hex,
  transitionWorkflowV1,
  WORKFLOW_EVENT_TYPES,
  WORKFLOW_GRAPH_V1,
  WORKFLOW_MACHINE_ID,
  WORKFLOW_STATES,
  type WorkflowEffectKindV1,
  type WorkflowEventTypeV1,
  type WorkflowEventV1,
  WorkflowRetryLimitReachedError,
  type WorkflowSnapshotV1,
  type WorkflowStateV1,
} from "./index.ts";

// Deterministic Park-Miller LCG (full 2^31 - 1 period, no bitwise ops).
const createSeededRandom = (initialSeed: number) => {
  let state = initialSeed;
  const next = (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  const int = (maxExclusive: number): number =>
    Math.floor(next() * maxExclusive);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  return { int, next, pick };
};

const HASH_A =
  "1111111111111111111111111111111111111111111111111111111111111111";
const HASH_B =
  "2222222222222222222222222222222222222222222222222222222222222222";
const SCOPE = {
  repositoryId: "darkfactory",
  paths: ["packages/jobs", "packages/state"],
} as const;
const FAILURE = { code: "transient_error", retryable: true } as const;

const meta = (eventId: string) => ({
  eventId,
  eventVersion: 1 as const,
  machineVersion: 1 as const,
  occurredAt: "2026-12-08T00:00:00.000Z",
});

const makeEvent = (
  type: WorkflowEventTypeV1,
  snapshot: WorkflowSnapshotV1,
  id: string
): WorkflowEventV1 => {
  switch (type) {
    case "RUN_SUBMITTED":
      return {
        ...meta(id),
        type,
        taskId: "task-inv",
        workspaceId: "ws-inv",
        taskRevision: 1,
        taskHash: HASH_A,
        scope: SCOPE,
      };
    case "PLAN_SUCCEEDED":
      return {
        ...meta(id),
        type,
        planEvidenceId: `plan-ev-${id}`,
        planHash: HASH_A,
        implementationScope: SCOPE,
      };
    case "PLAN_REVISION_REQUESTED":
      return {
        ...meta(id),
        type,
        clarification: `Refine step ${id}`,
      };
    case "APPROVAL_GRANTED": {
      const approvalId = `approval-${id}`;
      const binding =
        snapshot.state === "awaitingApproval" &&
        snapshot.context.pendingEffect?.kind === "implement"
          ? createWorkflowApprovalBindingV1(approvalId, snapshot)
          : {
              approvalId,
              machineId: WORKFLOW_MACHINE_ID,
              machineVersion: 1 as const,
              eventVersion: 1 as const,
              snapshotSequence: snapshot.sequence,
              journalHeadHash: snapshot.journalHeadHash,
              action: "implement" as const,
              effectHash: HASH_A,
              effectScope: SCOPE,
            };
      return {
        ...meta(id),
        type,
        approvalId,
        approvalHash: HASH_B,
        binding,
      };
    }
    case "APPROVAL_REJECTED":
      return {
        ...meta(id),
        type,
        approvalId: `reject-${id}`,
        reasonCode: "operator_rejected",
      };
    case "IMPLEMENTATION_SUCCEEDED":
      return {
        ...meta(id),
        type,
        implementationEvidenceId: `impl-ev-${id}`,
        changeHash: HASH_B,
        verificationScope: SCOPE,
      };
    case "VERIFICATION_SUCCEEDED":
      return {
        ...meta(id),
        type,
        verificationEvidenceId: `verify-ev-${id}`,
      };
    case "VERIFICATION_FAILED":
      return { ...meta(id), type, failure: FAILURE };
    case "EFFECT_FAILED": {
      const effectKind: WorkflowEffectKindV1 =
        snapshot.state === "implementing"
          ? "implement"
          : snapshot.state === "verifying"
            ? "verify"
            : "plan";
      return { ...meta(id), type, effectKind, failure: FAILURE };
    }
    case "RETRY_REQUESTED":
      return { ...meta(id), type, reasonCode: "operator_retry" };
    case "CANCEL_REQUESTED":
      return { ...meta(id), type, reasonCode: "operator_cancelled" };
    case "OPERATOR_MESSAGE_ADDED":
      return { ...meta(id), type, messageId: `msg-${id}` };
  }
};

const stepLive = (
  snapshot: WorkflowSnapshotV1,
  type: WorkflowEventTypeV1,
  id: string
): WorkflowSnapshotV1 =>
  transitionWorkflowV1(snapshot, makeEvent(type, snapshot, id), "live")
    .snapshot;

const buildRepresentativeSnapshots = (): Readonly<
  Record<WorkflowStateV1, WorkflowSnapshotV1>
> => {
  const draft = createInitialWorkflowSnapshotV1({
    runId: "run-matrix",
    ownerId: "owner-matrix",
  });
  const planning = stepLive(draft, "RUN_SUBMITTED", "e1");
  const awaitingApproval = stepLive(planning, "PLAN_SUCCEEDED", "e2");
  const implementing = stepLive(awaitingApproval, "APPROVAL_GRANTED", "e3");
  const verifying = stepLive(implementing, "IMPLEMENTATION_SUCCEEDED", "e4");
  const blocked = stepLive(planning, "EFFECT_FAILED", "e5");
  const completed = stepLive(verifying, "VERIFICATION_SUCCEEDED", "e6");
  const cancelled = stepLive(awaitingApproval, "APPROVAL_REJECTED", "e7");

  return {
    draft,
    planning,
    awaitingApproval,
    implementing,
    verifying,
    blocked,
    completed,
    cancelled,
  };
};

describe("workflow v1 exhaustive state-space and model-based invariants", () => {
  it("verifies all 96 (state, event) cells against WORKFLOW_GRAPH_V1 without mutating input", () => {
    const snapshots = buildRepresentativeSnapshots();
    let checkedCells = 0;

    for (const state of WORKFLOW_STATES) {
      const snapshot = snapshots[state];
      expect(snapshot.state).toBe(state);
      const allowed = new Set<WorkflowEventTypeV1>(WORKFLOW_GRAPH_V1[state]);

      for (const eventType of WORKFLOW_EVENT_TYPES) {
        checkedCells += 1;
        const before = structuredClone(snapshot);
        const event = makeEvent(eventType, snapshot, `${state}-${eventType}`);

        if (allowed.has(eventType)) {
          const result = transitionWorkflowV1(snapshot, event, "live");
          assertWorkflowSnapshotV1(result.snapshot);
          expect(result.snapshot.sequence).toBe(snapshot.sequence + 1);
          expect(result.snapshot.journalHeadHash).not.toBe(
            snapshot.journalHeadHash
          );
          if (state === "completed" || state === "cancelled") {
            throw new Error(`Terminal state ${state} accepted ${eventType}`);
          }
        } else {
          expect(
            () => transitionWorkflowV1(snapshot, event, "live"),
            `expected ${state} to reject ${eventType}`
          ).toThrow();
        }
        expect(snapshot).toEqual(before);
      }
    }

    expect(checkedCells).toBe(
      WORKFLOW_STATES.length * WORKFLOW_EVENT_TYPES.length
    );
    expect(WORKFLOW_GRAPH_V1.completed).toEqual([]);
    expect(WORKFLOW_GRAPH_V1.cancelled).toEqual([]);
  });

  it("never enters implementing from any state without an untampered approval binding", () => {
    const snapshots = buildRepresentativeSnapshots();
    const awaiting = snapshots.awaitingApproval;
    const valid = makeEvent("APPROVAL_GRANTED", awaiting, "valid") as Extract<
      WorkflowEventV1,
      { readonly type: "APPROVAL_GRANTED" }
    >;

    const tamperedVariants: readonly WorkflowEventV1[] = [
      { ...valid, approvalId: "different-id" },
      { ...valid, binding: { ...valid.binding, approvalId: "other-approval" } },
      {
        ...valid,
        binding: { ...valid.binding, snapshotSequence: awaiting.sequence + 1 },
      },
      { ...valid, binding: { ...valid.binding, journalHeadHash: HASH_B } },
      { ...valid, binding: { ...valid.binding, effectHash: HASH_B } },
      {
        ...valid,
        binding: {
          ...valid.binding,
          effectScope: { repositoryId: "other-repo", paths: ["packages/jobs"] },
        },
      },
    ];

    for (const tampered of tamperedVariants) {
      expect(() => transitionWorkflowV1(awaiting, tampered, "live")).toThrow();
    }

    // No non-awaiting state can transition into implementing via APPROVAL_GRANTED.
    for (const state of WORKFLOW_STATES) {
      if (state === "awaitingApproval") continue;
      const nonAwaiting = snapshots[state];
      const event = makeEvent("APPROVAL_GRANTED", nonAwaiting, `bad-${state}`);
      expect(() => transitionWorkflowV1(nonAwaiting, event, "live")).toThrow();
    }
  });

  it("preserves safety, monotonicity, retry bounds, and exact replay determinism across 200 seeded traces", () => {
    const rng = createSeededRandom(20_261_208);
    let totalTransitions = 0;
    let reachedCompleted = 0;
    let reachedCancelled = 0;
    let hitRetryCeiling = 0;

    for (let trial = 0; trial < 200; trial += 1) {
      const initial = createInitialWorkflowSnapshotV1({
        runId: `run-fuzz-${trial}`,
        ownerId: `owner-fuzz-${trial}`,
      });
      let current = initial;
      const acceptedEvents: WorkflowEventV1[] = [];

      for (let step = 0; step < 25; step += 1) {
        const candidates = WORKFLOW_GRAPH_V1[current.state];
        if (candidates.length === 0) break;

        // Probe a random disallowed event on alternating steps to ensure fail-closed refusal.
        if (step % 2 === 1) {
          const disallowed = WORKFLOW_EVENT_TYPES.filter(
            (type) => !candidates.includes(type)
          );
          if (disallowed.length > 0) {
            const badEvent = makeEvent(
              rng.pick(disallowed),
              current,
              `t${trial}-bad-${step}`
            );
            expect(() =>
              transitionWorkflowV1(current, badEvent, "live")
            ).toThrow();
          }
        }

        const retryBias =
          trial % 4 === 0
            ? candidates.filter(
                (type) =>
                  type === "EFFECT_FAILED" ||
                  type === "VERIFICATION_FAILED" ||
                  type === "RETRY_REQUESTED"
              )
            : [];
        const chosenType =
          retryBias.length > 0 && rng.int(4) < 3
            ? rng.pick(retryBias)
            : rng.pick(candidates);
        const event = makeEvent(chosenType, current, `t${trial}-s${step}`);
        const prevAttempts = { ...current.context.attempts };
        const prevSequence = current.sequence;
        const prevTaskRevision = current.context.taskRevision;

        let next: WorkflowSnapshotV1 | undefined;
        try {
          next = transitionWorkflowV1(current, event, "live").snapshot;
        } catch (error) {
          // Only legitimate guard refusals are allowed from graph-listed events.
          if (error instanceof WorkflowRetryLimitReachedError) {
            hitRetryCeiling += 1;
          } else {
            expect(chosenType).toBe("PLAN_REVISION_REQUESTED");
            expect(current.state).toBe("blocked");
            expect(current.context.failedStage).not.toBe("planning");
          }
        }
        if (next === undefined) continue;

        assertWorkflowSnapshotV1(next);
        expect(next.sequence).toBe(prevSequence + 1);
        if (chosenType === "PLAN_REVISION_REQUESTED") {
          expect(next.context.taskRevision).toBe((prevTaskRevision ?? 0) + 1);
          expect(next.context.attempts.plan).toBe(1);
        } else {
          expect(next.context.attempts.plan).toBeGreaterThanOrEqual(
            prevAttempts.plan
          );
        }
        expect(next.context.attempts.implement).toBeGreaterThanOrEqual(
          prevAttempts.implement
        );
        expect(next.context.attempts.verify).toBeGreaterThanOrEqual(
          prevAttempts.verify
        );
        expect(next.context.attempts.plan).toBeLessThanOrEqual(
          MAX_WORKFLOW_STAGE_ATTEMPTS_V1
        );
        expect(next.context.attempts.implement).toBeLessThanOrEqual(
          MAX_WORKFLOW_STAGE_ATTEMPTS_V1
        );
        expect(next.context.attempts.verify).toBeLessThanOrEqual(
          MAX_WORKFLOW_STAGE_ATTEMPTS_V1
        );

        acceptedEvents.push(event);
        current = next;
        totalTransitions += 1;
      }

      if (current.state === "completed") reachedCompleted += 1;
      if (current.state === "cancelled") reachedCancelled += 1;

      const replayed = replayWorkflowV1(initial, acceptedEvents);
      expect(replayed.effects).toEqual([]);
      expect(replayed.snapshot).toEqual(current);
    }

    expect(totalTransitions).toBeGreaterThan(500);
    expect(reachedCompleted).toBeGreaterThan(0);
    expect(reachedCancelled).toBeGreaterThan(0);
    expect(hitRetryCeiling).toBeGreaterThan(0);
  });

  it("canonicalizes nested records identically across 100 seeded key-order permutations", () => {
    const rng = createSeededRandom(99_113);
    const keys = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"];

    const buildRecord = (depth: number): Record<string, unknown> => {
      const record: Record<string, unknown> = {};
      const count = 2 + rng.int(5);
      for (let index = 0; index < count; index += 1) {
        const key = `${rng.pick(keys)}_${index}`;
        const choice = rng.int(5);
        if (choice === 0 && depth < 3) {
          record[key] = buildRecord(depth + 1);
        } else if (choice === 1 && depth < 3) {
          record[key] = [buildRecord(depth + 1), rng.int(100), "leaf"];
        } else if (choice === 2) {
          record[key] = rng.int(10_000) - 5000;
        } else if (choice === 3) {
          record[key] = rng.int(2) === 0;
        } else {
          record[key] = `val-${rng.int(1000)}`;
        }
      }
      return record;
    };

    const shuffleObject = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(shuffleObject);
      if (value === null || typeof value !== "object") return value;
      const entries = Object.entries(value as Record<string, unknown>);
      for (let index = entries.length - 1; index > 0; index -= 1) {
        const swap = rng.int(index + 1);
        const temp = entries[index]!;
        entries[index] = entries[swap]!;
        entries[swap] = temp;
      }
      const shuffled: Record<string, unknown> = {};
      for (const [key, item] of entries) {
        shuffled[key] = shuffleObject(item);
      }
      return shuffled;
    };

    for (let trial = 0; trial < 100; trial += 1) {
      const original = buildRecord(0);
      const permuted = shuffleObject(original);
      const canonicalA = canonicalJsonV1(original);
      const canonicalB = canonicalJsonV1(permuted);
      expect(canonicalA).toBe(canonicalB);
      expect(sha256Hex(canonicalA)).toBe(sha256Hex(canonicalB));
    }
  });
});
