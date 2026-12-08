import { describe, expect, it } from "vitest";

import { REDACTED, redact } from "./redaction.ts";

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

const SENSITIVE_FIELD_NAMES = [
  "password",
  "currentPassword",
  "db_password",
  "authorization",
  "cookie",
  "set-cookie",
  "accessToken",
  "refresh_token",
  "apiKey",
  "client_secret",
  "privateKey",
  "email",
  "phone",
  "resetUrl",
  "providerPayload",
] as const;

const SAFE_FIELD_NAMES = [
  "requestId",
  "status",
  "region",
  "durationMs",
  "count",
  "feature",
  "action",
  "outcome",
] as const;

const buildEmbeddedSecretString = (canary: string, kind: number): string => {
  switch (kind % 6) {
    case 0:
      return `Upstream failed with Bearer ${canary} on retry`;
    case 1:
      return `Authorization: Bearer ${canary}`;
    case 2:
      return `postgres://service:${canary}@db.example.internal:5432/app`;
    case 3:
      return `https://app.example.com/reset-password/${canary}?next=/home`;
    case 4:
      return `api_key="${canary}" status=ok`;
    default:
      return `-----BEGIN PRIVATE KEY-----\n${canary}\n-----END PRIVATE KEY-----`;
  }
};

describe("redact property-based security invariants", () => {
  it("never leaks secret canaries, is idempotent, deterministic, and non-mutating across 150 seeded payloads", () => {
    const rng = createSeededRandom(20_260_815);

    for (let trial = 0; trial < 150; trial += 1) {
      const canaries: string[] = [];

      const nextCanary = (): string => {
        const value = `CANARYSECRET${trial}X${canaries.length}Z${rng.int(900_000) + 100_000}`;
        canaries.push(value);
        return value;
      };

      const buildPayload = (depth: number): Record<string, unknown> => {
        const obj: Record<string, unknown> = {};
        const keyCount = 2 + rng.int(5);

        for (let index = 0; index < keyCount; index += 1) {
          const mode = rng.int(6);
          if (mode === 0) {
            // Sensitive key hiding a canary directly or in nested object.
            const key = rng.pick(SENSITIVE_FIELD_NAMES);
            obj[key] =
              rng.int(2) === 0
                ? nextCanary()
                : { nested: nextCanary(), extra: "hidden" };
          } else if (mode === 1) {
            // Innocent key hiding an embedded credential pattern.
            const key = `${rng.pick(SAFE_FIELD_NAMES)}_${index}`;
            obj[key] = buildEmbeddedSecretString(nextCanary(), rng.int(6));
          } else if (mode === 2 && depth < 3) {
            const key = `${rng.pick(SAFE_FIELD_NAMES)}_${index}`;
            obj[key] = buildPayload(depth + 1);
          } else if (mode === 3 && depth < 3) {
            const key = `${rng.pick(SAFE_FIELD_NAMES)}_${index}`;
            obj[key] = [
              buildEmbeddedSecretString(nextCanary(), rng.int(6)),
              buildPayload(depth + 1),
              rng.int(100),
            ];
          } else if (mode === 4) {
            const key = `${rng.pick(SAFE_FIELD_NAMES)}_${index}`;
            obj[key] = rng.int(1000);
          } else {
            const key = `${rng.pick(SAFE_FIELD_NAMES)}_${index}`;
            obj[key] = `safe-value-${rng.int(500)}`;
          }
        }
        return obj;
      };

      const payload = buildPayload(0);
      // Guarantee at least one canary per trial.
      payload["secret_guaranteed"] = nextCanary();

      const snapshotBefore = structuredClone(payload);
      const firstPass = redact(payload);
      const secondPass = redact(firstPass);
      const repeatPass = redact(payload);

      // 1. Non-mutation invariant.
      expect(payload).toEqual(snapshotBefore);

      // 2. Determinism invariant.
      expect(repeatPass).toEqual(firstPass);

      // 3. Idempotence invariant: redacting already-redacted output is a fixed point.
      expect(secondPass).toEqual(firstPass);

      // 4. No-leak invariant: zero canaries survive anywhere in serialized output.
      const serialized = JSON.stringify(firstPass);
      expect(serialized).toContain(REDACTED);
      for (const canary of canaries) {
        expect(serialized, `trial ${trial} leaked ${canary}`).not.toContain(
          canary
        );
      }
    }
  });
});
