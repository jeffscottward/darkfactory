// What: Owner-pinned private source snapshot lifecycle for isolated Graphify builds.
// Used by: scripts/graph/system.ts.
import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  deriveWorkspaceAliases,
  isTypeScriptSource,
  snapshotTypeScriptSource,
} from "./corpus.ts";
import type { GraphConfig } from "./graph.ts";
import {
  type GraphIdentity,
  type GraphPathHandle,
  type GraphSourceTools,
  graphIdentity,
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_TOTAL_BYTES,
  sameGraphIdentity,
} from "./source-files.ts";

const SNAPSHOT_OWNER = ".owner";

type PinnedTemporaryBase = Readonly<{
  path: string;
  handle: GraphPathHandle;
  identity: GraphIdentity;
}>;
type PinnedPrivateParent = Readonly<{
  base: PinnedTemporaryBase;
  path: string;
  handle: GraphPathHandle;
  identity: GraphIdentity;
}>;
type PinnedSnapshotRoot = Readonly<{
  parent: PinnedPrivateParent;
  path: string;
  handle: GraphPathHandle;
  identity: GraphIdentity;
}>;
type InitializedSnapshotMarker = Readonly<{
  initialized: true;
  handle: GraphPathHandle;
  identity: GraphIdentity;
}>;
type SnapshotMarkerState =
  | Readonly<{ initialized: false; handle?: GraphPathHandle }>
  | InitializedSnapshotMarker;

const createSnapshotGuards = (effectiveUserId: number, owner: string) => {
  const isTrustedTemporaryDirectory = (stats: Stats): boolean => {
    return (
      !stats.isSymbolicLink() &&
      stats.isDirectory() &&
      stats.uid === 0 &&
      ((stats.mode & 0o022) === 0 || (stats.mode & 0o1000) !== 0)
    );
  };
  const pinnedTemporaryBaseStats = async (base: PinnedTemporaryBase) => {
    try {
      const stats = await base.handle.stat();
      if (
        !(
          isTrustedTemporaryDirectory(stats) &&
          sameGraphIdentity(base.identity, stats)
        )
      )
        throw new Error("Graph source snapshot temporary base changed");
      return stats;
    } catch {
      throw new Error("Graph source snapshot temporary base changed");
    }
  };
  const assertPinnedTemporaryBasePath = async (
    base: PinnedTemporaryBase
  ): Promise<void> => {
    const pinned = await pinnedTemporaryBaseStats(base);
    let current: Stats;
    try {
      current = await lstat(base.path);
    } catch {
      throw new Error("Graph source snapshot temporary base changed");
    }
    if (
      !(
        isTrustedTemporaryDirectory(current) &&
        sameGraphIdentity(pinned, current)
      )
    )
      throw new Error("Graph source snapshot temporary base changed");
  };
  const pinnedPrivateStats = async (parent: PinnedPrivateParent) => {
    try {
      const stats = await parent.handle.stat();
      if (
        !stats.isDirectory() ||
        (stats.mode & 0o777) !== 0o700 ||
        stats.uid !== effectiveUserId ||
        !sameGraphIdentity(parent.identity, stats)
      )
        throw new Error("Graph source snapshot private namespace changed");
      return stats;
    } catch {
      throw new Error("Graph source snapshot private namespace changed");
    }
  };
  const assertPinnedPrivatePath = async (
    parent: PinnedPrivateParent
  ): Promise<void> => {
    const pinned = await pinnedPrivateStats(parent);
    let current: Stats;
    try {
      current = await lstat(parent.path);
    } catch {
      throw new Error("Graph source snapshot private namespace changed");
    }
    if (
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      (current.mode & 0o777) !== 0o700 ||
      current.uid !== effectiveUserId ||
      !sameGraphIdentity(pinned, current)
    )
      throw new Error("Graph source snapshot private namespace changed");
  };
  const pinnedSnapshotStats = async (snapshot: PinnedSnapshotRoot) => {
    try {
      const stats = await snapshot.handle.stat();
      if (
        !(stats.isDirectory() && sameGraphIdentity(snapshot.identity, stats))
      ) {
        throw new Error("Graph source snapshot ownership changed");
      }
      return stats;
    } catch {
      throw new Error("Graph source snapshot ownership changed");
    }
  };
  const assertPinnedSnapshotPath = async (
    snapshot: PinnedSnapshotRoot,
    path: string
  ): Promise<void> => {
    const pinned = await pinnedSnapshotStats(snapshot);
    let current: Stats;
    try {
      current = await lstat(path);
    } catch {
      throw new Error("Graph source snapshot ownership changed");
    }
    if (
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      !sameGraphIdentity(pinned, current)
    )
      throw new Error("Graph source snapshot ownership changed");
  };
  const pinnedMarkerStats = async (
    handle: GraphPathHandle,
    expected?: GraphIdentity
  ) => {
    try {
      const stats = await handle.stat();
      if (
        !stats.isFile() ||
        (expected !== undefined && !sameGraphIdentity(expected, stats))
      )
        throw new Error("Graph source snapshot marker ownership changed");
      return stats;
    } catch {
      throw new Error("Graph source snapshot marker ownership changed");
    }
  };
  const ownerPathStats = async (path: string): Promise<Stats> => {
    try {
      return await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("Graph source snapshot ownership marker is missing");
      }
      throw new Error("Graph source snapshot marker ownership changed");
    }
  };
  const readPinnedOwner = async (
    handle: GraphPathHandle,
    expected: Readonly<{ dev: number; ino: number; size: number }>
  ): Promise<string> => {
    if (
      !Number.isSafeInteger(expected.size) ||
      expected.size < 0 ||
      expected.size > 128
    )
      throw new Error("Graph source snapshot marker ownership changed");
    const content = Buffer.alloc(expected.size);
    let offset = 0;
    try {
      while (offset < content.length) {
        const { bytesRead } = await handle.read(
          content,
          offset,
          content.length - offset,
          offset
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const current = await handle.stat();
      if (
        offset !== content.length ||
        !current.isFile() ||
        current.size !== expected.size ||
        !sameGraphIdentity(expected, current)
      )
        throw new Error("Graph source snapshot marker ownership changed");
    } catch {
      throw new Error("Graph source snapshot marker ownership changed");
    }
    return content.toString("utf8");
  };
  const assertPinnedMarkerPath = async (
    path: string,
    marker: SnapshotMarkerState
  ): Promise<void> => {
    const handle = marker.handle;
    if (!handle) {
      try {
        await lstat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error("Graph source snapshot marker ownership changed");
      }
      throw new Error("Graph source snapshot marker ownership changed");
    }
    const expected = marker.initialized ? marker.identity : undefined;
    const pinned = await pinnedMarkerStats(handle, expected);
    const current = await ownerPathStats(path);
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      !sameGraphIdentity(pinned, current)
    )
      throw new Error("Graph source snapshot marker ownership changed");
    if (
      marker.initialized &&
      (await readPinnedOwner(handle, pinned)) !== owner
    ) {
      throw new Error("Graph source snapshot ownership changed");
    }
    const pinnedAfterRead = await pinnedMarkerStats(handle, expected);
    const currentAfterRead = await ownerPathStats(path);
    if (
      currentAfterRead.isSymbolicLink() ||
      !currentAfterRead.isFile() ||
      !sameGraphIdentity(pinnedAfterRead, currentAfterRead)
    )
      throw new Error("Graph source snapshot marker ownership changed");
  };
  const assertOwnedSnapshot = async (
    snapshot: PinnedSnapshotRoot,
    path: string,
    marker: SnapshotMarkerState
  ): Promise<void> => {
    await assertPinnedSnapshotPath(snapshot, path);
    await assertPinnedMarkerPath(join(path, SNAPSHOT_OWNER), marker);
    await assertPinnedSnapshotPath(snapshot, path);
  };
  const removeOwnedPrivateParent = async (
    parent: PinnedPrivateParent
  ): Promise<void> => {
    await assertPinnedTemporaryBasePath(parent.base);
    await assertPinnedPrivatePath(parent);
    await assertPinnedTemporaryBasePath(parent.base);
    await rm(parent.path, { recursive: true });
  };
  const removeOwnedSnapshot = async (
    snapshot: PinnedSnapshotRoot,
    marker: SnapshotMarkerState
  ): Promise<void> => {
    const parent = snapshot.parent;
    await assertPinnedTemporaryBasePath(parent.base);
    await assertPinnedPrivatePath(parent);
    const quarantinePath = join(parent.path, `.quarantine-${randomUUID()}`);
    await rename(snapshot.path, quarantinePath);
    await assertOwnedSnapshot(snapshot, quarantinePath, marker);
    await assertOwnedSnapshot(snapshot, quarantinePath, marker);
    // The root-owned temp chain and this 0700 namespace isolate other UIDs and concurrent runs.
    // The trusted Graphify child shares our UID; hostile same-UID mutation is out of scope.
    await removeOwnedPrivateParent(parent);
  };
  return Object.freeze({
    isTrustedTemporaryDirectory,
    assertPinnedTemporaryBasePath,
    assertPinnedPrivatePath,
    assertOwnedSnapshot,
    removeOwnedPrivateParent,
    removeOwnedSnapshot,
  });
};

export const createGraphSourceSnapshot = async (
  snapshotRoot: string,
  tools: GraphSourceTools,
  config: GraphConfig
): Promise<Readonly<{ path: string; cleanup: () => Promise<void> }>> => {
  const { listConfiguredSourceFiles, readGraphSourceBounded } = tools;
  const owner = randomUUID();
  const temporaryNamePrefix = `darkfactory-graph-${createHash("sha256").update(snapshotRoot).digest("hex").slice(0, 16)}-`;
  if (typeof process.geteuid !== "function") {
    throw new Error("Graph source snapshot requires effective user identity");
  }
  const effectiveUserId = process.geteuid();
  const {
    isTrustedTemporaryDirectory,
    assertPinnedTemporaryBasePath,
    assertPinnedPrivatePath,
    assertOwnedSnapshot,
    removeOwnedPrivateParent,
    removeOwnedSnapshot,
  } = createSnapshotGuards(effectiveUserId, owner);
  let cleanupStarted = false;
  let privateContext: PinnedPrivateParent | undefined;
  let snapshotContext: PinnedSnapshotRoot | undefined;
  let initializedMarker: InitializedSnapshotMarker | undefined;
  let privateHandle: GraphPathHandle | undefined;
  let snapshotHandle: GraphPathHandle | undefined;
  let markerHandle: GraphPathHandle | undefined;
  let temporaryBaseHandle: GraphPathHandle | undefined;
  const closePinnedHandles = async (): Promise<void> => {
    const handles = [
      markerHandle,
      snapshotHandle,
      privateHandle,
      temporaryBaseHandle,
    ];
    markerHandle = undefined;
    snapshotHandle = undefined;
    privateHandle = undefined;
    temporaryBaseHandle = undefined;
    let closeFailure: unknown;
    for (const handle of handles) {
      if (!handle) continue;
      try {
        await handle.close();
      } catch (error) {
        if (closeFailure === undefined) closeFailure = error;
      }
    }
    if (closeFailure !== undefined) throw closeFailure;
  };
  let total = 0;
  try {
    const canonicalTemporaryBase = await realpath("/tmp");
    const temporaryPaths: string[] = [];
    let temporaryPath = canonicalTemporaryBase;
    while (true) {
      temporaryPaths.push(temporaryPath);
      const parentPath = dirname(temporaryPath);
      if (parentPath === temporaryPath) break;
      temporaryPath = parentPath;
    }
    for (const path of temporaryPaths.reverse()) {
      const stats = await lstat(path);
      if (!isTrustedTemporaryDirectory(stats)) {
        throw new Error("Graph source snapshot temporary base is unsafe");
      }
    }
    const openedTemporaryBase = await open(
      canonicalTemporaryBase,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY
    );
    temporaryBaseHandle = openedTemporaryBase;
    const pinnedTemporaryBase = await openedTemporaryBase.stat();
    const currentTemporaryBase = await lstat(canonicalTemporaryBase);
    if (
      !(
        isTrustedTemporaryDirectory(pinnedTemporaryBase) &&
        isTrustedTemporaryDirectory(currentTemporaryBase) &&
        sameGraphIdentity(pinnedTemporaryBase, currentTemporaryBase)
      )
    )
      throw new Error("Graph source snapshot temporary base changed");
    const base: PinnedTemporaryBase = Object.freeze({
      path: canonicalTemporaryBase,
      handle: openedTemporaryBase,
      identity: graphIdentity(pinnedTemporaryBase),
    });
    await assertPinnedTemporaryBasePath(base);
    const parentPath = await mkdtemp(
      join(canonicalTemporaryBase, temporaryNamePrefix)
    );
    await assertPinnedTemporaryBasePath(base);
    await chmod(parentPath, 0o700);
    const openedPrivateParent = await open(
      parentPath,
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    privateHandle = openedPrivateParent;
    const pinnedPrivate = await openedPrivateParent.stat();
    const currentPrivate = await lstat(parentPath);
    if (
      !pinnedPrivate.isDirectory() ||
      (pinnedPrivate.mode & 0o777) !== 0o700 ||
      pinnedPrivate.uid !== effectiveUserId ||
      currentPrivate.isSymbolicLink() ||
      !currentPrivate.isDirectory() ||
      (currentPrivate.mode & 0o777) !== 0o700 ||
      currentPrivate.uid !== effectiveUserId ||
      !sameGraphIdentity(pinnedPrivate, currentPrivate)
    )
      throw new Error("Graph source snapshot private namespace changed");
    const parent: PinnedPrivateParent = Object.freeze({
      base,
      path: parentPath,
      handle: openedPrivateParent,
      identity: graphIdentity(pinnedPrivate),
    });
    privateContext = parent;
    const rootPath = join(parentPath, "active");
    await mkdir(rootPath, { mode: 0o700 });
    const openedSnapshotRoot = await open(
      rootPath,
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    snapshotHandle = openedSnapshotRoot;
    const pinnedSnapshot = await openedSnapshotRoot.stat();
    const currentSnapshot = await lstat(rootPath);
    if (
      !pinnedSnapshot.isDirectory() ||
      currentSnapshot.isSymbolicLink() ||
      !currentSnapshot.isDirectory() ||
      !sameGraphIdentity(pinnedSnapshot, currentSnapshot)
    )
      throw new Error("Graph source snapshot ownership changed");
    const ownedSnapshot: PinnedSnapshotRoot = Object.freeze({
      parent,
      path: rootPath,
      handle: openedSnapshotRoot,
      identity: graphIdentity(pinnedSnapshot),
    });
    snapshotContext = ownedSnapshot;
    const openedMarker = await open(
      join(rootPath, SNAPSHOT_OWNER),
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW |
        constants.O_RDWR,
      0o600
    );
    markerHandle = openedMarker;
    await openedMarker.writeFile(owner, "utf8");
    await openedMarker.sync();
    const pinnedMarker = await openedMarker.stat();
    if (!pinnedMarker.isFile()) {
      throw new Error("Graph source snapshot marker ownership changed");
    }
    const ownedMarker: InitializedSnapshotMarker = Object.freeze({
      initialized: true,
      handle: openedMarker,
      identity: graphIdentity(pinnedMarker),
    });
    initializedMarker = ownedMarker;
    const sourcePaths = await listConfiguredSourceFiles(config);
    const workspaceManifests = await Promise.all(
      sourcePaths
        .filter((path) => /^packages\/[^/]+\/package\.json$/.test(path))
        .map(async (path) => ({
          directory: dirname(path),
          source: Buffer.from(
            await readGraphSourceBounded(path, MAX_SOURCE_FILE_BYTES),
            "latin1"
          ).toString("utf8"),
        }))
    );
    const aliases = deriveWorkspaceAliases(workspaceManifests);

    for (const path of sourcePaths) {
      const raw = await readGraphSourceBounded(path, MAX_SOURCE_FILE_BYTES);
      let snapshot: Readonly<{ path: string; content: string }>;
      try {
        snapshot = isTypeScriptSource(path)
          ? snapshotTypeScriptSource(
              path,
              Buffer.from(raw, "latin1").toString("utf8"),
              aliases
            )
          : { path, content: raw };
      } catch (error) {
        const detail =
          error instanceof Error ? error.message.split("\n", 1)[0] : "unknown";
        throw new Error(
          `TypeScript snapshot rewrite failed: ${path}: ${detail}`
        );
      }
      const encoded = isTypeScriptSource(path)
        ? Buffer.from(snapshot.content, "utf8")
        : Buffer.from(snapshot.content, "latin1");
      if (encoded.byteLength > MAX_SOURCE_FILE_BYTES)
        throw new Error("Snapshot source file is too large");
      total += encoded.byteLength;
      if (total > MAX_SOURCE_TOTAL_BYTES)
        throw new Error("Architectural source corpus is too large");
      const destination = join(rootPath, snapshot.path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, encoded, { flag: "wx", mode: 0o600 });
    }
    await assertPinnedPrivatePath(parent);
    await assertOwnedSnapshot(ownedSnapshot, rootPath, ownedMarker);
    await assertPinnedPrivatePath(parent);
    async function cleanup(): Promise<void> {
      if (cleanupStarted) {
        throw new Error("Graph source snapshot cleanup already attempted");
      }
      cleanupStarted = true;
      try {
        await removeOwnedSnapshot(ownedSnapshot, ownedMarker);
      } catch (error) {
        await closePinnedHandles().catch(() => undefined);
        throw error;
      }
      await closePinnedHandles();
    }
    return Object.freeze({ path: rootPath, cleanup });
  } catch (error) {
    const marker: SnapshotMarkerState =
      initializedMarker ??
      (markerHandle
        ? Object.freeze({ initialized: false, handle: markerHandle })
        : Object.freeze({ initialized: false }));
    if (snapshotContext) {
      cleanupStarted = true;
      await removeOwnedSnapshot(snapshotContext, marker).catch(() => undefined);
    } else if (privateContext) {
      await removeOwnedPrivateParent(privateContext).catch(() => undefined);
    }
    await closePinnedHandles().catch(() => undefined);
    throw error;
  }
};
