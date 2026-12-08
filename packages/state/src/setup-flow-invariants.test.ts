import { describe, expect, it } from "vitest";
import { transition } from "xstate";

import {
  type SetupFlowContext,
  type SetupFlowEvent,
  setupFlowMachine,
} from "./setup-flow.ts";

const createSeededRandom = (initialSeed: number) => {
  let state = initialSeed;
  const next = (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  const int = (maxExclusive: number): number =>
    Math.floor(next() * maxExclusive);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  return { int, pick };
};

type SetupState =
  | "details"
  | "preferences"
  | "review"
  | "submitting"
  | "failure"
  | "success";

const ALL_STATES: readonly SetupState[] = [
  "details",
  "preferences",
  "review",
  "submitting",
  "failure",
  "success",
];

const ALL_EVENTS: readonly SetupFlowEvent[] = [
  { type: "SET_DETAILS_COMPLETE", value: true },
  { type: "SET_DETAILS_COMPLETE", value: false },
  { type: "SET_PREFERENCES_COMPLETE", value: true },
  { type: "SET_PREFERENCES_COMPLETE", value: false },
  { type: "NEXT" },
  { type: "BACK" },
  { type: "SUBMIT" },
  { type: "SUCCEED" },
  { type: "FAIL", message: "boom" },
  { type: "RETRY" },
];

describe("setupFlowMachine exhaustive and model-based invariants", () => {
  it("verifies all 60 (state, event) transitions keep success absorbing and enforce NEXT guards", () => {
    let checked = 0;

    for (const state of ALL_STATES) {
      const baseContext: SetupFlowContext = {
        detailsComplete: state !== "details",
        error: state === "failure" ? "prior error" : null,
        preferencesComplete:
          state === "review" ||
          state === "submitting" ||
          state === "failure" ||
          state === "success",
        submissionAttempts:
          state === "details" || state === "preferences" ? 0 : 1,
      };

      for (const event of ALL_EVENTS) {
        checked += 1;
        const resolved = setupFlowMachine.resolveState({
          value: state,
          context: baseContext,
        });
        const [next] = transition(setupFlowMachine, resolved, event);

        if (state === "success") {
          expect(next.value).toBe("success");
          expect(next.context).toEqual(baseContext);
        }
        // Explicitly assert guard refusal when prerequisite flag is false.
        if (event.type === "NEXT" && state === "details") {
          expect(next.value).toBe("details");
        }
        if (event.type === "NEXT" && state === "preferences") {
          expect(next.value).toBe("preferences");
        }
        expect(next.context.submissionAttempts).toBeGreaterThanOrEqual(
          baseContext.submissionAttempts
        );
        if (next.value !== "failure") {
          expect(next.context.error).toBeNull();
        }
      }
    }

    // Explicitly assert NEXT advances once each guard flag is true.
    const [toPreferences] = transition(
      setupFlowMachine,
      setupFlowMachine.resolveState({
        value: "details",
        context: {
          detailsComplete: true,
          error: null,
          preferencesComplete: false,
          submissionAttempts: 0,
        },
      }),
      { type: "NEXT" }
    );
    expect(toPreferences.value).toBe("preferences");

    const [toReview] = transition(
      setupFlowMachine,
      setupFlowMachine.resolveState({
        value: "preferences",
        context: {
          detailsComplete: true,
          error: null,
          preferencesComplete: true,
          submissionAttempts: 0,
        },
      }),
      { type: "NEXT" }
    );
    expect(toReview.value).toBe("review");

    expect(checked).toBe(ALL_STATES.length * ALL_EVENTS.length);
  });

  it("preserves guard reachability, attempt monotonicity, and error hygiene over 150 seeded walks", () => {
    const rng = createSeededRandom(42_424_242);
    let reachedSuccess = 0;
    let reachedFailure = 0;

    for (let walk = 0; walk < 150; walk += 1) {
      let current = setupFlowMachine.resolveState({
        value: "details",
        context: {
          detailsComplete: false,
          error: null,
          preferencesComplete: false,
          submissionAttempts: 0,
        },
      });

      for (let step = 0; step < 30; step += 1) {
        const event = rng.pick(ALL_EVENTS);
        const prevAttempts = current.context.submissionAttempts;
        const prevState = current.value;
        const [next] = transition(setupFlowMachine, current, event);

        // Monotonic submission counter.
        expect(next.context.submissionAttempts).toBeGreaterThanOrEqual(
          prevAttempts
        );

        // Guard invariants: never enter downstream states without prerequisites.
        if (next.value === "preferences") {
          expect(next.context.detailsComplete).toBe(true);
        }
        if (
          next.value === "review" ||
          next.value === "submitting" ||
          next.value === "failure" ||
          next.value === "success"
        ) {
          expect(next.context.detailsComplete).toBe(true);
          expect(next.context.preferencesComplete).toBe(true);
        }

        // Error is populated only in failure state.
        if (next.value === "failure") {
          expect(typeof next.context.error).toBe("string");
          reachedFailure += 1;
        } else {
          expect(next.context.error).toBeNull();
        }

        // Terminal absorbing state.
        if (prevState === "success") {
          expect(next.value).toBe("success");
          expect(next.context).toEqual(current.context);
        }

        current = next;
      }

      if (current.value === "success") reachedSuccess += 1;
    }

    expect(reachedSuccess).toBeGreaterThan(0);
    expect(reachedFailure).toBeGreaterThan(0);
  });
});
