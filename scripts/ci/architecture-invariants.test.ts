import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseJsonc } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import {
  extractModuleSpecifiers,
  findCrossPackageDeepImports,
  findDisallowedAppDatabaseImports,
  findRelaxedStrictTsconfigs,
  findServerActionDirectives,
  findUnpoisonedServerExports,
  type PackageExportsEntry,
  type SourceEntry,
  type TsconfigEntry,
} from "./architecture-invariants.ts";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));

const TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/u;
const PROD_SOURCE = /^(?:apps|packages)\/[^/]+\/src\/.*\.(?:[cm]?[jt]sx?)$/u;
const TSCONFIG_FILE = /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/u;

// Only explicit composition-root files in apps/* may reach @darkfactory/db directly.
const ALLOWED_APP_DB_PATHS = [
  "apps/*/src/server/**",
  "apps/*/src/app/api/**",
  "apps/web/src/lib/request-database-diagnostics.ts",
] as const;

const REQUIRED_STRICT_TS_FLAGS: Readonly<Record<string, boolean>> = {
  allowJs: false,
  exactOptionalPropertyTypes: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  noPropertyAccessFromIndexSignature: true,
  noUncheckedIndexedAccess: true,
  noUncheckedSideEffectImports: true,
  strict: true,
  verbatimModuleSyntax: true,
};

const trackedFiles = execFileAsync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 10 * 1024 * 1024,
}).then(({ stdout }) => stdout.split("\0").filter((entry) => entry.length > 0));

const loadProdSources = async (): Promise<readonly SourceEntry[]> => {
  const paths = (await trackedFiles).filter(
    (file) =>
      PROD_SOURCE.test(file) && !TEST_FILE.test(file) && !file.endsWith(".d.ts")
  );
  return Promise.all(
    paths.map(async (path) => ({
      path,
      source: await readFile(join(root, path), "utf8"),
    }))
  );
};

describe("architecture invariant detectors", () => {
  it("extracts static, dynamic, require, import-type, and import-equals specifiers across TS/TSX/JSX", () => {
    expect(
      extractModuleSpecifiers(
        "apps/web/src/view.tsx",
        [
          'import type { A } from "@darkfactory/api";',
          'export { b } from "./local.ts";',
          "export const c = 1;",
          'type DbHandle = import("@darkfactory/db/server").Database;',
          'import legacyDb = require("@darkfactory/db");',
          'const d = await import("@darkfactory/db/server");',
          'const e = require("./helper.js");',
          "const f = helper();",
          "const g = require(dynamicName);",
          "export const View = () => <div />;",
        ].join("\n")
      )
    ).toEqual([
      "@darkfactory/api",
      "./local.ts",
      "@darkfactory/db/server",
      "@darkfactory/db",
      "@darkfactory/db/server",
      "./helper.js",
    ]);
    expect(
      extractModuleSpecifiers(
        "apps/web/src/plain.jsx",
        "export const x = <p/>;"
      )
    ).toEqual([]);
  });

  it("rejects server exports without ordered browser unsupported stubs and sideEffects", () => {
    const manifests: readonly PackageExportsEntry[] = [
      {
        path: "packages/good/package.json",
        exports: {
          ".": "./src/index.ts",
          "./server": {
            workerd: "./src/server/index.ts",
            browser: "./src/server/unsupported.ts",
            import: "./src/server/index.ts",
            default: "./src/server/index.ts",
          },
        },
        sideEffects: ["./src/server/unsupported.ts"],
        existingFiles: new Set(["packages/good/src/server/unsupported.ts"]),
      },
      {
        path: "packages/good-bool/package.json",
        exports: {
          "./server": { browser: "./src/server/unsupported.ts" },
        },
        sideEffects: true,
        existingFiles: new Set([
          "packages/good-bool/src/server/unsupported.ts",
        ]),
      },
      {
        path: "packages/empty/package.json",
        existingFiles: new Set(),
      },
      {
        path: "packages/bad/package.json",
        exports: {
          "./server": "./src/server/index.ts",
          "./server/missing-stub": { browser: "./src/server/unsupported.ts" },
          "./server/wrong-target": { browser: "./src/server/index.ts" },
          "./server/bad-order": {
            import: "./src/server/index.ts",
            default: "./src/server/index.ts",
            browser: "./src/server/unsupported.ts",
          },
        },
        sideEffects: false,
        existingFiles: new Set(["packages/bad/src/server/unsupported.ts"]),
      },
    ];

    expect(findUnpoisonedServerExports(manifests)).toEqual([
      'packages/bad/package.json: export "./server" must declare a browser unsupported stub',
      'packages/bad/package.json: export "./server/bad-order" browser stub "./src/server/unsupported.ts" must be listed in sideEffects',
      'packages/bad/package.json: export "./server/bad-order" must list "browser" before "import" and "default"',
      'packages/bad/package.json: export "./server/missing-stub" browser stub "./src/server/unsupported.ts" must be listed in sideEffects',
      'packages/bad/package.json: export "./server/wrong-target" must declare a browser unsupported stub',
    ]);

    expect(
      findUnpoisonedServerExports([
        {
          path: "packages/missing/package.json",
          exports: {
            "./server": { browser: "./src/server/unsupported.ts" },
          },
          sideEffects: ["./src/server/unsupported.ts"],
          existingFiles: new Set(),
        },
      ])
    ).toEqual([
      'packages/missing/package.json: export "./server" browser stub "packages/missing/src/server/unsupported.ts" does not exist',
    ]);
  });

  it("rejects module-level and inline server action directives while ignoring normal strings", () => {
    const entries: readonly SourceEntry[] = [
      {
        path: "apps/web/src/app/top.ts",
        source: '"use strict";\n"use server";\nexport const run = () => 1;\n',
      },
      {
        path: "apps/web/src/app/inline.ts",
        source:
          'export const action = async () => {\n  "use server";\n  return 1;\n};\n',
      },
      {
        path: "apps/web/src/app/plain.ts",
        source: "export const plain = 1;\n",
      },
      {
        path: "apps/web/src/app/clean.ts",
        source:
          'export const label = "use server";\nexport const empty = () => {};\nexport const fn = () => {\n  const x = "use server";\n  return x;\n};\n',
      },
    ];

    expect(findServerActionDirectives(entries)).toEqual([
      'apps/web/src/app/inline.ts: "use server" directives are forbidden (use oRPC contracts)',
      'apps/web/src/app/top.ts: "use server" directives are forbidden (use oRPC contracts)',
    ]);
  });

  it("rejects direct @darkfactory/db imports from app pages and components", () => {
    const entries: readonly SourceEntry[] = [
      {
        path: "packages/api/src/service.ts",
        source: 'import { db } from "@darkfactory/db/server";',
      },
      {
        path: "apps/web/src/server/request-scope.ts",
        source: 'import { db } from "@darkfactory/db/server";',
      },
      {
        path: "apps/web/src/app/(portal)/clean-page.tsx",
        source: 'import { Card } from "@darkfactory/ui";',
      },
      {
        path: "apps/web/src/app/(portal)/page.tsx",
        source:
          'import { x } from "@darkfactory/db";\nimport { y } from "@darkfactory/db/server";\nimport { z } from "@darkfactory/ui";',
      },
    ];

    expect(
      findDisallowedAppDatabaseImports(entries, ALLOWED_APP_DB_PATHS)
    ).toEqual([
      'apps/web/src/app/(portal)/page.tsx: disallowed direct database import "@darkfactory/db" (call oRPC instead)',
      'apps/web/src/app/(portal)/page.tsx: disallowed direct database import "@darkfactory/db/server" (call oRPC instead)',
    ]);
  });

  it("rejects deep workspace src imports and relative imports escaping a package root", () => {
    const entries: readonly SourceEntry[] = [
      {
        path: "scripts/ci/helper.ts",
        source: 'import { x } from "../../packages/db/src/server/client.ts";',
      },
      {
        path: "apps/web/src/features/demo/clean.ts",
        source: 'import { x } from "@darkfactory/ui";',
      },
      {
        path: "apps/web/src/features/demo/page.ts",
        source: [
          'import { a } from "@darkfactory/api";',
          'import { b } from "@darkfactory/api/src/server/index.ts";',
          'import { c } from "./local.ts";',
          'import { d } from "../../../../packages/db/src/server/client.ts";',
        ].join("\n"),
      },
    ];

    expect(findCrossPackageDeepImports(entries)).toEqual([
      'apps/web/src/features/demo/page.ts: deep workspace import "@darkfactory/api/src/server/index.ts" bypasses package exports',
      'apps/web/src/features/demo/page.ts: relative import "../../../../packages/db/src/server/client.ts" escapes apps/web',
    ]);
  });

  it("rejects workspace tsconfigs that skip root tsconfig.base.json, relax flags, or disable strict sub-flags", () => {
    const configs: readonly TsconfigEntry[] = [
      {
        path: "packages/good/tsconfig.json",
        extends: "../../tsconfig.base.json",
      },
      {
        path: "packages/fake-base/tsconfig.json",
        extends: "./tsconfig.base.json",
      },
      {
        path: "packages/bad-extends/tsconfig.json",
        compilerOptions: { strict: true },
      },
      {
        path: "packages/relaxed/tsconfig.json",
        extends: "../../tsconfig.base.json",
        compilerOptions: {
          strict: false,
          allowJs: true,
          strictNullChecks: false,
          noImplicitAny: false,
        },
      },
    ];

    expect(
      findRelaxedStrictTsconfigs(REQUIRED_STRICT_TS_FLAGS, configs)
    ).toEqual([
      "packages/bad-extends/tsconfig.json: must extend root tsconfig.base.json",
      "packages/fake-base/tsconfig.json: must extend root tsconfig.base.json",
      "packages/relaxed/tsconfig.json: disables strict sub-flag compilerOptions.noImplicitAny",
      "packages/relaxed/tsconfig.json: disables strict sub-flag compilerOptions.strictNullChecks",
      "packages/relaxed/tsconfig.json: relaxes compilerOptions.allowJs from false to true",
      "packages/relaxed/tsconfig.json: relaxes compilerOptions.strict from true to false",
    ]);
  });
});

describe("repository architecture invariants", { timeout: 30_000 }, () => {
  it("poisons every ./server* package export with an ordered, sideEffect-listed browser unsupported stub", async () => {
    const tracked = await trackedFiles;
    const existing = new Set(tracked);
    const manifestPaths = tracked.filter((file) =>
      /^(?:apps|packages)\/[^/]+\/package\.json$/u.test(file)
    );
    expect(manifestPaths.length).toBeGreaterThan(0);

    const manifests: PackageExportsEntry[] = await Promise.all(
      manifestPaths.map(async (path) => {
        const parsed = JSON.parse(await readFile(join(root, path), "utf8")) as {
          exports?: Readonly<Record<string, unknown>>;
          sideEffects?: unknown;
        };
        return {
          path,
          ...(parsed.exports === undefined ? {} : { exports: parsed.exports }),
          ...(parsed.sideEffects === undefined
            ? {}
            : { sideEffects: parsed.sideEffects }),
          existingFiles: existing,
        };
      })
    );

    expect(findUnpoisonedServerExports(manifests)).toEqual([]);
  });

  it("forbids server actions, direct app database imports, and cross-package deep imports", async () => {
    const sources = await loadProdSources();
    expect(sources.length).toBeGreaterThan(0);

    expect(findServerActionDirectives(sources)).toEqual([]);
    expect(
      findDisallowedAppDatabaseImports(sources, ALLOWED_APP_DB_PATHS)
    ).toEqual([]);
    expect(findCrossPackageDeepImports(sources)).toEqual([]);
  });

  it("keeps every workspace tsconfig extending root tsconfig.base.json without weakening strict flags", async () => {
    const base = parseJsonc(
      await readFile(join(root, "tsconfig.base.json"), "utf8")
    ) as { compilerOptions?: Readonly<Record<string, unknown>> };
    for (const [flag, requiredValue] of Object.entries(
      REQUIRED_STRICT_TS_FLAGS
    )) {
      expect(base.compilerOptions?.[flag], flag).toBe(requiredValue);
    }

    const tsconfigPaths = (await trackedFiles).filter(
      (file) => TSCONFIG_FILE.test(file) && file !== "tsconfig.base.json"
    );
    expect(tsconfigPaths.length).toBeGreaterThan(0);

    const configs: TsconfigEntry[] = await Promise.all(
      tsconfigPaths.map(async (path) => {
        const parsed = parseJsonc(await readFile(join(root, path), "utf8")) as {
          extends?: unknown;
          compilerOptions?: Readonly<Record<string, unknown>>;
        };
        return {
          path,
          ...(parsed.extends === undefined ? {} : { extends: parsed.extends }),
          ...(parsed.compilerOptions === undefined
            ? {}
            : { compilerOptions: parsed.compilerOptions }),
        };
      })
    );

    expect(
      findRelaxedStrictTsconfigs(REQUIRED_STRICT_TS_FLAGS, configs)
    ).toEqual([]);
  });
});
