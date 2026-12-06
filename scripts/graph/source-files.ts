// What: Repository-contained source discovery, exclusion matching, bounded reads and atomic writes for Graphify.
// Used by: scripts/graph/system.ts and scripts/graph/snapshot.ts.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { GraphConfig, GraphFileInfo } from "./graph.ts";

export const MAX_SOURCE_FILE_BYTES = 8_388_608;
const MAX_SOURCE_FILES = 20_000;
export const MAX_SOURCE_TOTAL_BYTES = 134_217_728;

export type GraphIdentity = Readonly<{ dev: number; ino: number }>;
export type GraphPathHandle = Awaited<ReturnType<typeof open>>;

export const graphIdentity = (
  stats: Readonly<{ dev: number; ino: number }>
): GraphIdentity => {
  return Object.freeze({ dev: stats.dev, ino: stats.ino });
};
export const sameGraphIdentity = (
  left: Readonly<{ dev: number; ino: number }>,
  right: Readonly<{ dev: number; ino: number }>
): boolean => left.dev === right.dev && left.ino === right.ino;
const portable = (path: string): string => path.replaceAll("\\", "/");

export const isGraphSourceExcluded = (
  path: string,
  excludes: readonly string[]
): boolean => {
  return excludes.some((excluded) => {
    if (excluded.endsWith("/**")) {
      const rootPath = excluded.slice(0, -3);
      return (
        rootPath.length > 0 &&
        (path === rootPath || path.startsWith(`${rootPath}/`))
      );
    }
    return (
      path === excluded ||
      path.startsWith(`${excluded}/`) ||
      path.split("/").includes(excluded)
    );
  });
};

export type GraphSourceTools = Readonly<{
  containedPath: (path: string) => string;
  inspectPath: (path: string) => Promise<GraphFileInfo>;
  readBounded: (path: string, maximumBytes?: number) => Promise<string>;
  readGraphSourceBounded: (
    path: string,
    maximumBytes: number
  ) => Promise<string>;
  listConfiguredSourceFiles: (
    config: GraphConfig
  ) => Promise<readonly string[]>;
  writeAtomic: (path: string, content: string) => Promise<void>;
}>;

export const createGraphSourceTools = (
  repositoryRoot: string
): GraphSourceTools => {
  const containedPath = (path: string): string => {
    const absolute = resolve(repositoryRoot, path);
    const repositoryRelative = relative(repositoryRoot, absolute);
    if (
      repositoryRelative === ".." ||
      repositoryRelative.startsWith(
        `..${process.platform === "win32" ? "\\" : "/"}`
      )
    ) {
      throw new Error("Graph path escapes the repository");
    }
    return absolute;
  };

  type GraphSourceKind = "file" | "directory";
  type GraphSourceAncestor = Readonly<{
    path: string;
    canonical: string;
    dev: number;
    ino: number;
  }>;
  type ValidatedGraphSource = Readonly<{
    path: string;
    absolute: string;
    identity: GraphIdentity;
    ancestors: readonly GraphSourceAncestor[];
    size: number;
  }>;
  type GraphSourceStats = Readonly<{
    dev: number;
    ino: number;
    isDirectory: () => boolean;
    isFile: () => boolean;
  }>;
  const graphSourceRelation = (absolute: string): string | undefined => {
    const relation = relative(repositoryRoot, absolute);
    return isAbsolute(relation) ||
      relation === ".." ||
      relation.startsWith(`..${sep}`)
      ? undefined
      : relation;
  };
  const graphSourceKindError = (path: string, kind: GraphSourceKind): Error => {
    return new Error(
      kind === "directory"
        ? `Graph source root is not a regular directory: ${path}`
        : `Graph source file is not regular: ${path}`
    );
  };
  const hasGraphSourceAncestorIdentity = (
    expected: Readonly<{ dev: number; ino: number }>,
    actual: GraphSourceStats
  ): boolean => actual.isDirectory() && sameGraphIdentity(expected, actual);
  const hasGraphSourceKind = (
    kind: GraphSourceKind,
    stats: GraphSourceStats
  ): boolean => (kind === "directory" ? stats.isDirectory() : stats.isFile());
  const snapshotGraphSourceAncestors = async (
    directory: string
  ): Promise<readonly GraphSourceAncestor[]> => {
    const relation = relative(repositoryRoot, directory);
    const paths = [repositoryRoot];
    let current = repositoryRoot;
    if (relation.length > 0) {
      for (const segment of relation.split(sep)) {
        current = join(current, segment);
        paths.push(current);
      }
    }
    const snapshots: GraphSourceAncestor[] = [];
    for (const ancestor of paths) {
      const stats = await lstat(ancestor);
      if (stats.isSymbolicLink())
        throw new Error("Graph source path contains a symbolic link");
      if (!stats.isDirectory())
        throw new Error("Graph source ancestor is not a regular directory");
      const canonical = await realpath(ancestor);
      if (graphSourceRelation(canonical) === undefined)
        throw new Error("Graph source path escapes the repository");
      const canonicalStats = await lstat(canonical);
      if (!hasGraphSourceAncestorIdentity(stats, canonicalStats))
        throw new Error("Graph source ancestor identity changed");
      snapshots.push(
        Object.freeze({
          path: ancestor,
          canonical,
          dev: stats.dev,
          ino: stats.ino,
        })
      );
    }
    return Object.freeze(snapshots);
  };
  const assertGraphSourceAncestors = async (
    snapshots: readonly GraphSourceAncestor[]
  ): Promise<void> => {
    for (const snapshot of snapshots) {
      const stats = await lstat(snapshot.path);
      if (stats.isSymbolicLink())
        throw new Error("Graph source path contains a symbolic link");
      if (!hasGraphSourceAncestorIdentity(snapshot, stats))
        throw new Error("Graph source ancestor identity changed");
      const canonical = await realpath(snapshot.path);
      if (graphSourceRelation(canonical) === undefined)
        throw new Error("Graph source path escapes the repository");
      if (canonical !== snapshot.canonical)
        throw new Error("Graph source ancestor identity changed");
    }
  };
  const validateGraphSource = async (
    path: string,
    kind: GraphSourceKind
  ): Promise<ValidatedGraphSource> => {
    try {
      const absolute = containedPath(path);
      const ancestors = await snapshotGraphSourceAncestors(
        kind === "directory" ? absolute : dirname(absolute)
      );
      const stats = await lstat(absolute);
      if (stats.isSymbolicLink())
        throw new Error("Graph source path contains a symbolic link");
      if (!hasGraphSourceKind(kind, stats))
        throw graphSourceKindError(path, kind);
      const canonical = await realpath(absolute);
      const canonicalRelation = graphSourceRelation(canonical);
      if (canonicalRelation === undefined)
        throw new Error("Graph source path escapes the repository");
      const canonicalPath = portable(canonicalRelation) || ".";
      const canonicalStats = await lstat(canonical);
      if (
        canonicalStats.isSymbolicLink() ||
        !sameGraphIdentity(stats, canonicalStats)
      )
        throw new Error("Graph source identity changed");
      await assertGraphSourceAncestors(ancestors);
      const current = await lstat(absolute);
      if (current.isSymbolicLink() || !sameGraphIdentity(stats, current))
        throw new Error("Graph source identity changed");
      return Object.freeze({
        path: canonicalPath,
        absolute: canonical,
        identity: graphIdentity(current),
        ancestors,
        size: current.size,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw graphSourceKindError(path, kind);
      throw error;
    }
  };

  const inspectPath = async (path: string): Promise<GraphFileInfo> => {
    try {
      const stats = await lstat(containedPath(path));
      if (stats.isSymbolicLink())
        return Object.freeze({ kind: "symlink", size: stats.size });
      if (stats.isFile())
        return Object.freeze({ kind: "file", size: stats.size });
      if (stats.isDirectory())
        return Object.freeze({ kind: "directory", size: stats.size });
      return Object.freeze({ kind: "other", size: stats.size });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return Object.freeze({ kind: "missing", size: 0 });
      throw error;
    }
  };

  const readBounded = async (
    path: string,
    maximumBytes = 67_108_864,
    expectedIdentity?: GraphIdentity,
    validatePath?: () => Promise<void>
  ): Promise<string> => {
    const handle = await open(
      containedPath(path),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      const stats = await handle.stat();
      if (expectedIdentity && !sameGraphIdentity(expectedIdentity, stats)) {
        throw new Error("Graph source identity changed");
      }
      if (!stats.isFile() || stats.size > maximumBytes)
        throw new Error("Graph read exceeds its bound");
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const buffer = Buffer.allocUnsafe(
          Math.min(65_536, maximumBytes - total + 1)
        );
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maximumBytes)
          throw new Error("Graph read exceeds its bound");
        chunks.push(buffer.subarray(0, bytesRead));
      }
      await validatePath?.();
      if (
        expectedIdentity &&
        !sameGraphIdentity(expectedIdentity, await handle.stat())
      ) {
        throw new Error("Graph source identity changed");
      }
      return Buffer.concat(chunks, total).toString("latin1");
    } finally {
      await handle.close();
    }
  };

  const readGraphSourceBounded = async (
    path: string,
    maximumBytes: number
  ): Promise<string> => {
    const source = await validateGraphSource(path, "file");
    if (source.size > maximumBytes)
      throw new Error("Architectural source file is too large");
    return readBounded(source.path, maximumBytes, source.identity, async () => {
      await assertGraphSourceAncestors(source.ancestors);
      const current = await validateGraphSource(source.path, "file");
      if (
        current.absolute !== source.absolute ||
        !sameGraphIdentity(source.identity, current.identity)
      )
        throw new Error("Graph source identity changed");
      return;
    });
  };

  const collectDirectory = async (
    directory: ValidatedGraphSource,
    config: GraphConfig,
    collected: string[]
  ): Promise<void> => {
    await assertGraphSourceAncestors(directory.ancestors);
    const entries = await readdir(directory.absolute, { withFileTypes: true });
    await assertGraphSourceAncestors(directory.ancestors);
    const immediateFileCount = entries.reduce((count, entry) => {
      const path = portable(join(directory.path, entry.name)).replace(
        /^\.\//,
        ""
      );
      return !(
        isGraphSourceExcluded(path, config.source.excludes) ||
        entry.isSymbolicLink()
      ) &&
        entry.isFile() &&
        config.source.extensions.includes(extname(entry.name).toLowerCase())
        ? count + 1
        : count;
    }, 0);
    if (collected.length + immediateFileCount > MAX_SOURCE_FILES) {
      throw new Error("Architectural source corpus has too many files");
    }
    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name)
    )) {
      const path = portable(join(directory.path, entry.name)).replace(
        /^\.\//,
        ""
      );
      if (
        isGraphSourceExcluded(path, config.source.excludes) ||
        entry.isSymbolicLink()
      )
        continue;
      if (entry.isDirectory()) {
        await collectDirectory(
          await validateGraphSource(path, "directory"),
          config,
          collected
        );
      } else if (
        entry.isFile() &&
        config.source.extensions.includes(extname(entry.name).toLowerCase())
      ) {
        const source = await validateGraphSource(path, "file");
        collected.push(source.path);
        if (collected.length > MAX_SOURCE_FILES)
          throw new Error("Architectural source corpus has too many files");
      }
    }
    await assertGraphSourceAncestors(directory.ancestors);
  };

  const listConfiguredSourceFiles = async (
    config: GraphConfig
  ): Promise<readonly string[]> => {
    const collected: string[] = [];
    for (const root of config.source.roots) {
      await collectDirectory(
        await validateGraphSource(root, "directory"),
        config,
        collected
      );
    }
    for (const path of config.source.files) {
      const source = await validateGraphSource(path, "file");
      if (!isGraphSourceExcluded(source.path, config.source.excludes))
        collected.push(source.path);
    }
    return Object.freeze([...new Set(collected)].sort());
  };

  const writeAtomic = async (path: string, content: string): Promise<void> => {
    const target = containedPath(path);
    const parent = dirname(target);
    const parentStats = await lstat(parent);
    if (!parentStats.isDirectory() || parentStats.isSymbolicLink())
      throw new Error("Graph write parent must be a regular directory");
    const realParent = await realpath(parent);
    const parentRelative = relative(repositoryRoot, realParent);
    if (
      parentRelative === ".." ||
      parentRelative.startsWith(
        `..${process.platform === "win32" ? "\\" : "/"}`
      )
    ) {
      throw new Error("Graph write target escapes the repository");
    }
    const targetInfo = await inspectPath(path);
    if (!["missing", "file"].includes(targetInfo.kind))
      throw new Error("Graph write target must be a regular file");
    const temporary = join(
      parent,
      `.graphify-manifest-${process.pid}-${randomUUID()}.tmp`
    );
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        temporary,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW |
          constants.O_WRONLY,
        0o600
      );
      await handle.writeFile(content, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, target);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  return Object.freeze({
    containedPath,
    inspectPath,
    readBounded,
    readGraphSourceBounded,
    listConfiguredSourceFiles,
    writeAtomic,
  });
};
