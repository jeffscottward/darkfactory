import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageDirectory = fileURLToPath(new URL("../../..", import.meta.url));
const resolveInlineWith = (conditions: readonly string[]) => {
  return spawnSync(
    process.execPath,
    [
      ...conditions.map((condition) => `--conditions=${condition}`),
      "--input-type=module",
      "--eval",
      'process.stdout.write(import.meta.resolve("@darkfactory/jobs/server/inline"))',
    ],
    { cwd: packageDirectory, encoding: "utf8" }
  );
};

describe("inline jobs package boundary", () => {
  it("orders Worker conditions before browser poison and Node fallbacks", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8")
    );

    expect(Object.keys(manifest.exports["./server/inline"])).toEqual([
      "workerd",
      "worker",
      "browser",
      "import",
      "default",
    ]);
    return expect(manifest.sideEffects).toEqual([
      "./src/server/unsupported.ts",
    ]);
  });

  it("fails closed for browser-only resolution through a dependency-free poison module", async () => {
    const resolution = resolveInlineWith(["browser"]);
    const poisonSource = await readFile(
      new URL("../unsupported.ts", import.meta.url),
      "utf8"
    );

    expect({ status: resolution.status, stderr: resolution.stderr }).toEqual({
      status: 0,
      stderr: "",
    });
    expect(resolution.stdout).toMatch(/\/src\/server\/unsupported\.ts$/);
    expect(poisonSource).not.toMatch(/^\s*import\s/m);
    expect(poisonSource).not.toMatch(
      /celery|flower|redis|rabbitmq|amqp|broker/i
    );
    return await expect(import("../unsupported.ts")).rejects.toThrow(
      "@darkfactory/jobs/server/inline is unavailable in browser bundles"
    );
  }, 15_000);

  return it.each(["workerd", "worker"])(
    "resolves the real inline module for simultaneous %s and browser conditions",
    (workerCondition) => {
      const resolution = resolveInlineWith([workerCondition, "browser"]);

      expect({ status: resolution.status, stderr: resolution.stderr }).toEqual({
        status: 0,
        stderr: "",
      });
      return expect(resolution.stdout).toMatch(
        /\/src\/server\/inline\/inline\.ts$/
      );
    }
  );
});
