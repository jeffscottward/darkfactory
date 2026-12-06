import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  type DirectoryHygieneOptions,
  findNearDuplicateSiblingDirectories,
  formatNearDuplicateSiblingReport,
  type NearDuplicateSiblingGroup,
  normalizeDirectorySegment,
} from "./directory-hygiene.ts";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

describe("directory hygiene normalization", () => {
  it("normalizes case, hyphens, underscores, and spaces while keeping leading dots distinct", () => {
    expect(normalizeDirectorySegment("app-host")).toBe("apphost");
    expect(normalizeDirectorySegment("App_Host")).toBe("apphost");
    expect(normalizeDirectorySegment("foo bar")).toBe("foobar");
    expect(normalizeDirectorySegment(".github")).toBe(".github");
    expect(normalizeDirectorySegment("github")).toBe("github");
    expect(normalizeDirectorySegment(".foo-bar")).toBe(".foobar");
    expect(normalizeDirectorySegment("(auth)")).toBe("(auth)");
  });
});

describe("near-duplicate sibling directory detection", () => {
  it("detects separator, case, and English plural collisions under the same parent", () => {
    const trackedFiles = [
      "README.md",
      "infra/app-host/main.tf",
      "infra/apphost/setup.sh",
      "src/foo-bar/a.ts",
      "src/foo_bar/b.ts",
      "src/FooBar/c.ts",
      "src/foobar/d.ts",
      "test/a.test.ts",
      "tests/b.test.ts",
      "pkg/cache/a.ts",
      "pkg/caches/b.ts",
      "pkg/database/a.ts",
      "pkg/databases/b.ts",
      "pkg/api/a.ts",
      "pkg/apis/b.ts",
      "pkg/db/a.ts",
      "pkg/dbs/b.ts",
      "pkg/box/a.ts",
      "pkg/boxes/b.ts",
      "pkg/status/a.ts",
      "pkg/statuses/b.ts",
      "pkg/utility/a.ts",
      "pkg/utilities/b.ts",
      "dots/.doc/a.md",
      "dots/.docs/b.md",
    ];

    const findings: readonly NearDuplicateSiblingGroup[] =
      findNearDuplicateSiblingDirectories(trackedFiles);

    expect(findings).toEqual([
      {
        parent: ".",
        canonical: "test",
        siblings: ["test", "tests"],
      },
      {
        parent: "dots",
        canonical: ".doc",
        siblings: [".doc", ".docs"],
      },
      {
        parent: "infra",
        canonical: "apphost",
        siblings: ["app-host", "apphost"],
      },
      {
        parent: "pkg",
        canonical: "api",
        siblings: ["api", "apis"],
      },
      {
        parent: "pkg",
        canonical: "box",
        siblings: ["box", "boxes"],
      },
      {
        parent: "pkg",
        canonical: "cache",
        siblings: ["cache", "caches"],
      },
      {
        parent: "pkg",
        canonical: "database",
        siblings: ["database", "databases"],
      },
      {
        parent: "pkg",
        canonical: "db",
        siblings: ["db", "dbs"],
      },
      {
        parent: "pkg",
        canonical: "status",
        siblings: ["status", "statuses"],
      },
      {
        parent: "pkg",
        canonical: "utility",
        siblings: ["utilities", "utility"],
      },
      {
        parent: "src",
        canonical: "foobar",
        siblings: ["FooBar", "foo-bar", "foo_bar", "foobar"],
      },
    ]);
  });

  it("ignores distinct siblings, single-character stems, route groups, dotfiles, and cousins in different parents", () => {
    const trackedFiles = [
      "a/one.ts",
      "as/two.ts",
      ".a/one.ts",
      ".as/two.ts",
      ".github/workflows/ci.yml",
      "github/client.ts",
      "apps/web/src/app/(auth)/sign-in/page.tsx",
      "apps/web/src/app/(auth)/sign-up/page.tsx",
      "apps/web/src/app/auth/route.ts",
      "packages/a/test/x.ts",
      "packages/b/tests/y.ts",
      "packages/jobs/src/server/workflow-repository/a.ts",
      "packages/jobs/src/server/workflow-runtime/b.ts",
      "packages/jobs/src/server/workflow-worker/c.ts",
    ];

    expect(findNearDuplicateSiblingDirectories(trackedFiles)).toEqual([]);
  });

  it("merges transitive plural chains regardless of component rank order", () => {
    const trackedFiles = [
      "nested/bu/a.ts",
      "nested/bus/b.ts",
      "nested/buses/c.ts",
      "nested/buse/d.ts",
    ];

    expect(findNearDuplicateSiblingDirectories(trackedFiles)).toEqual([
      {
        parent: "nested",
        canonical: "bu",
        siblings: ["bu", "bus", "buse", "buses"],
      },
    ]);
  });

  it("supports an explicit parent:canonical allowlist for downstream repos", () => {
    const trackedFiles = [
      "infra/app-host/a.tf",
      "infra/apphost/b.tf",
      "src/doc/a.md",
      "src/docs/b.md",
    ];
    const options: DirectoryHygieneOptions = {
      allowlist: new Set(["infra:apphost"]),
    };

    expect(findNearDuplicateSiblingDirectories(trackedFiles, {})).toHaveLength(
      2
    );
    expect(findNearDuplicateSiblingDirectories(trackedFiles, options)).toEqual([
      {
        parent: "src",
        canonical: "doc",
        siblings: ["doc", "docs"],
      },
    ]);
  });

  it("formats clean and failing diagnostic reports", () => {
    expect(formatNearDuplicateSiblingReport([])).toBe(
      "No near-duplicate sibling directories found."
    );
    expect(
      formatNearDuplicateSiblingReport([
        {
          parent: ".",
          canonical: "test",
          siblings: ["test", "tests"],
        },
        {
          parent: "infra",
          canonical: "apphost",
          siblings: ["app-host", "apphost"],
        },
      ])
    ).toBe(
      [
        "Near-duplicate sibling directories detected:",
        "- <repo root>: test, tests (canonical: test)",
        "- infra: app-host, apphost (canonical: apphost)",
      ].join("\n")
    );
  });

  return it("enforces zero near-duplicate sibling directories across tracked repository files", async () => {
    const { stdout } = await execFileAsync("git", ["ls-files", "-z"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const trackedFiles = stdout.split("\0").filter((entry) => entry.length > 0);
    const findings = findNearDuplicateSiblingDirectories(trackedFiles);

    expect(findings, formatNearDuplicateSiblingReport(findings)).toEqual([]);
  });
});
