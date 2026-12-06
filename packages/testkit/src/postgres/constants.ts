// What: Shared PostgreSQL testkit timeout and lock constants.
// Used by: packages/testkit/src/postgres/url.ts, admin.ts, and postgres.ts.
export const CONNECTION_TIMEOUT_MILLISECONDS = 5000;
export const STATEMENT_TIMEOUT_MILLISECONDS = 15_000;
export const LOCK_TIMEOUT_MILLISECONDS = 5000;
// DROP DATABASE forces an immediate checkpoint and waits for its fsync, and
// concurrent drops queue behind the same checkpointer. On 2026-11-03 a loaded
// rig needed 7.3 s for one checkpoint, so 5 s failed CI cleanup. 30 s covers
// two queued checkpoints with margin and stays below the 60 s cleanup hooks.
export const DATABASE_DROP_TIMEOUT_MILLISECONDS = 30_000;
// A same-name creation waits on the name lock while a drop holds it, so its
// lock, statement and query bounds must outlast one full drop.
export const DATABASE_NAME_LOCK_WAIT_MILLISECONDS =
  DATABASE_DROP_TIMEOUT_MILLISECONDS + LOCK_TIMEOUT_MILLISECONDS;
export const DATABASE_DROP_POLL_MILLISECONDS = 25;
export const DATABASE_LOCK_KEY_PREFIX = "darkfactory-testkit:";
