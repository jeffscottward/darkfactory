// What: Node filesystem and process adapters for Graphify builds, verification and snapshots.
// Used by: scripts/graph.ts and scripts/graph/system.test.ts.
import { createHash } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GraphFileSystem, GraphProcess } from "./graph.ts";
import {
  graphProcessEnvironment as graphProcessEnvironmentImpl,
  nodeGraphProcess as nodeGraphProcessImpl,
} from "./process.ts";
import { createGraphSourceSnapshot } from "./snapshot.ts";
import {
  createGraphSourceTools,
  isGraphSourceExcluded as isGraphSourceExcludedImpl,
} from "./source-files.ts";

const SNAPSHOT_ROOT = ".graphify/source-snapshot";
const repositoryRoot = await realpath(process.cwd());
const sourceTools = createGraphSourceTools(repositoryRoot);

const graphFileSystemAt = (snapshotRoot: string): GraphFileSystem =>
  Object.freeze({
    exists: async (path) =>
      (await sourceTools.inspectPath(path)).kind !== "missing",
    inspect: sourceTools.inspectPath,
    readText: sourceTools.readBounded,
    writeText: sourceTools.writeAtomic,
    resetGraphOutput: async (graphPath) => {
      const outputDirectory = dirname(graphPath);
      const targets = [
        graphPath,
        join(outputDirectory, "cache"),
        join(outputDirectory, ".graphify_analysis.json"),
        join(outputDirectory, "manifest.json"),
      ];
      for (const target of targets) {
        const info = await sourceTools.inspectPath(target);
        if (info.kind === "missing") continue;
        if (info.kind !== "file" && info.kind !== "directory") {
          throw new Error("Graph output contains an unsafe generated path");
        }
        await rm(sourceTools.containedPath(target), {
          force: true,
          recursive: info.kind === "directory",
        });
      }
    },
    listSourceFiles: sourceTools.listConfiguredSourceFiles,
    createSourceSnapshot: (config) =>
      createGraphSourceSnapshot(snapshotRoot, sourceTools, config),
  });

export const isGraphSourceExcluded = isGraphSourceExcludedImpl;

export const createNodeGraphFileSystem = (
  snapshotNamespace: string
): GraphFileSystem => {
  return graphFileSystemAt(
    `${SNAPSHOT_ROOT}-${createHash("sha256").update(snapshotNamespace).digest("hex")}`
  );
};

export const nodeGraphFileSystem = graphFileSystemAt(SNAPSHOT_ROOT);

export const graphProcessEnvironment = graphProcessEnvironmentImpl;

export const nodeGraphProcess: GraphProcess = nodeGraphProcessImpl;
