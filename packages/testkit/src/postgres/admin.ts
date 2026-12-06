// What: PostgreSQL test-database locks, catalog identity checks and bounded drop/verify routines.
// Used by: packages/testkit/src/postgres.ts.
import { Client, type ClientConfig, type QueryResultRow } from "pg";
import {
  DATABASE_DROP_POLL_MILLISECONDS,
  DATABASE_DROP_TIMEOUT_MILLISECONDS,
  DATABASE_LOCK_KEY_PREFIX,
} from "./constants.ts";
import { quoteIdentifier, TEST_DATABASE_PREFIX } from "./url.ts";

export type DatabaseIdentity = Readonly<{
  databaseOid: number;
  ownerOid: number;
}>;

export const queryWithClient = async <
  Row extends QueryResultRow = QueryResultRow,
>(
  client: Client,
  statement: string,
  values?: unknown[]
): Promise<readonly Row[]> => {
  const result = await client.query<Row>(statement, values);
  return result.rows;
};

const pause = (durationMillis: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, durationMillis));
};

const hasPostgresErrorCode = (error: unknown, code: string): boolean => {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
};

export class PostgresCleanupDeadlineError extends Error {}
class PostgresCleanupBlockedError extends Error {
  readonly code = "55006";
}

export const cleanupDeadlineError = (): PostgresCleanupDeadlineError => {
  return new PostgresCleanupDeadlineError(
    "Postgres test database cleanup exceeded its bounded deadline"
  );
};

export const runBeforeDeadline = async <Result>(
  deadline: number,
  operation: () => Promise<Result>
): Promise<Result> => {
  const remainingMillis = Math.ceil(deadline - performance.now());
  if (remainingMillis <= 0) throw cleanupDeadlineError();

  let timeout!: ReturnType<typeof setTimeout>;
  try {
    const result = await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(cleanupDeadlineError()),
          remainingMillis
        );
      }),
    ]);
    if (performance.now() >= deadline) throw cleanupDeadlineError();
    return result;
  } finally {
    clearTimeout(timeout);
  }
};

const queryRowsBeforeDeadline = async <
  Row extends QueryResultRow = QueryResultRow,
>(
  client: Client,
  deadline: number,
  statement: string,
  values?: unknown[]
): Promise<readonly Row[]> => {
  const result = await runBeforeDeadline(deadline, () =>
    client.query<Row>(statement, values)
  );
  return result.rows;
};

const databaseLockKey = (databaseName: string): string => {
  return `${DATABASE_LOCK_KEY_PREFIX}${databaseName}`;
};

export const acquireDatabaseNameLock = async (
  client: Client,
  databaseName: string,
  deadline?: number
): Promise<void> => {
  const statement = "SELECT pg_advisory_lock(hashtextextended($1, 0))";
  const values = [databaseLockKey(databaseName)];
  if (deadline === undefined) {
    await client.query(statement, values);
    return;
  }
  await queryRowsBeforeDeadline(client, deadline, statement, values);
};

export const releaseDatabaseNameLock = async (
  client: Client,
  databaseName: string,
  deadline?: number
): Promise<void> => {
  const statement =
    "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked";
  const values = [databaseLockKey(databaseName)];
  const rows =
    deadline === undefined
      ? (await client.query<{ unlocked: boolean }>(statement, values)).rows
      : await queryRowsBeforeDeadline<{ unlocked: boolean }>(
          client,
          deadline,
          statement,
          values
        );
  if (rows.length !== 1 || rows[0]?.unlocked !== true) {
    throw new Error(
      "Postgres test database advisory lock release was not proven"
    );
  }
};

export const assertPostgresOid = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `Postgres test database cleanup returned an invalid ${label}`
    );
  }
  return value;
};

const readOwnedDatabaseIdentity = async (
  maintenanceClient: Client,
  deadline: number,
  databaseName: string
): Promise<
  | Readonly<{
      currentRoleOid: number;
      databaseOid: number;
      ownerOid: number;
    }>
  | undefined
> => {
  const rows = await queryRowsBeforeDeadline<{
    current_role_oid: number;
    database_oid: number;
    owner_oid: number;
  }>(
    maintenanceClient,
    deadline,
    "SELECT d.oid AS database_oid, d.datdba AS owner_oid, r.oid AS current_role_oid FROM pg_database AS d JOIN pg_roles AS r ON r.rolname = current_user WHERE d.datname = $1",
    [databaseName]
  );
  if (rows.length === 0) return undefined;
  if (rows.length !== 1) {
    throw new Error(
      "Postgres test database cleanup returned an invalid database identity"
    );
  }
  const row = rows[0];
  if (row === undefined) {
    throw new Error(
      "Postgres test database cleanup returned an invalid database identity"
    );
  }
  return {
    currentRoleOid: assertPostgresOid(row.current_role_oid, "current role OID"),
    databaseOid: assertPostgresOid(row.database_oid, "database OID"),
    ownerOid: assertPostgresOid(row.owner_oid, "database owner OID"),
  };
};

export const readConnectedDatabaseIdentity = async (
  client: Client
): Promise<DatabaseIdentity> => {
  const rows = await queryWithClient<{
    database_oid: number;
    owner_oid: number;
  }>(
    client,
    "SELECT d.oid AS database_oid, d.datdba AS owner_oid FROM pg_database AS d WHERE d.datname = current_database()"
  );
  if (rows.length !== 1 || rows[0] === undefined) {
    throw new Error(
      "Postgres test database connection returned an invalid database identity"
    );
  }
  return {
    databaseOid: assertPostgresOid(rows[0].database_oid, "database OID"),
    ownerOid: assertPostgresOid(rows[0].owner_oid, "database owner OID"),
  };
};

export const readCatalogDatabaseIdentity = async (
  client: Client,
  databaseName: string
): Promise<DatabaseIdentity | undefined> => {
  const rows = await queryWithClient<{
    database_oid: number;
    owner_oid: number;
  }>(
    client,
    "SELECT oid AS database_oid, datdba AS owner_oid FROM pg_database WHERE datname = $1",
    [databaseName]
  );
  if (rows.length === 0) return undefined;
  if (rows.length !== 1 || rows[0] === undefined) {
    throw new Error(
      "Postgres test database connection guard returned an invalid database identity"
    );
  }
  return {
    databaseOid: assertPostgresOid(rows[0].database_oid, "database OID"),
    ownerOid: assertPostgresOid(rows[0].owner_oid, "database owner OID"),
  };
};

const confirmOwnedDatabaseIdentity = async (
  maintenanceClient: Client,
  databaseName: string,
  expectedIdentity: DatabaseIdentity,
  deadline: number,
  onOriginalRemoved: () => void
): Promise<boolean> => {
  const identity = await readOwnedDatabaseIdentity(
    maintenanceClient,
    deadline,
    databaseName
  );
  if (identity === undefined) {
    onOriginalRemoved();
    return false;
  }
  if (identity.databaseOid !== expectedIdentity.databaseOid) {
    onOriginalRemoved();
    throw new Error(
      "Refusing to drop a same-name replacement database for a stale test handle"
    );
  }
  if (
    identity.ownerOid !== expectedIdentity.ownerOid ||
    identity.currentRoleOid !== expectedIdentity.ownerOid
  ) {
    throw new Error(
      "Refusing to drop a test database whose owner identity no longer matches the creating role"
    );
  }
  return true;
};

const assertNoPreparedTransactions = async (
  maintenanceClient: Client,
  databaseName: string,
  deadline: number
): Promise<void> => {
  const rows = await queryRowsBeforeDeadline<{
    has_prepared_transactions: boolean;
  }>(
    maintenanceClient,
    deadline,
    "SELECT EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE database = $1::name) AS has_prepared_transactions",
    [databaseName]
  );
  const hasPreparedTransactions = rows[0]?.has_prepared_transactions;
  if (typeof hasPreparedTransactions !== "boolean") {
    throw new Error(
      "Postgres test database cleanup returned an invalid prepared-transaction inventory"
    );
  }
  if (hasPreparedTransactions) {
    throw new PostgresCleanupBlockedError(
      "Postgres test database cleanup is blocked by a prepared transaction"
    );
  }
};

const retainObjectInUseDiagnostic = (
  objectInUseError: unknown,
  laterError: unknown
): AggregateError =>
  new AggregateError(
    [
      objectInUseError,
      ...(laterError instanceof AggregateError
        ? laterError.errors
        : [laterError]),
    ],
    "Postgres test database cleanup retained its SQLSTATE 55006 diagnostic"
  );

const runWithObjectInUseDiagnostic = async <Result>(
  objectInUseError: unknown | undefined,
  operation: () => Promise<Result>
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (objectInUseError === undefined) throw error;
    throw retainObjectInUseDiagnostic(objectInUseError, error);
  }
};

const readActiveClientConnectionCount = async (
  maintenanceClient: Client,
  databaseOid: number,
  deadline: number
): Promise<number> => {
  const connections = await queryRowsBeforeDeadline<{
    connection_count: number;
  }>(
    maintenanceClient,
    deadline,
    "SELECT count(*)::int AS connection_count FROM pg_stat_activity WHERE datid = $1::oid AND backend_type = 'client backend' AND pid <> pg_backend_pid()",
    [databaseOid]
  );
  const count = connections[0]?.connection_count;
  if (!Number.isSafeInteger(count) || count === undefined || count < 0) {
    throw new Error(
      "Postgres test database cleanup returned an invalid connection count"
    );
  }
  return count;
};

const verifyDatabaseDroppedFromCatalog = async (
  maintenanceClient: Client,
  databaseOid: number,
  deadline: number,
  objectInUseError: unknown | undefined
): Promise<void> => {
  const result = await runWithObjectInUseDiagnostic(objectInUseError, () =>
    queryRowsBeforeDeadline<{
      database_exists: boolean;
    }>(
      maintenanceClient,
      deadline,
      "SELECT EXISTS (SELECT 1 FROM pg_database WHERE oid = $1::oid) AS database_exists",
      [databaseOid]
    )
  );
  if (result[0]?.database_exists !== false) {
    const verificationError = new Error(
      "Postgres test database remained in the catalog after cleanup"
    );
    if (objectInUseError !== undefined) {
      throw retainObjectInUseDiagnostic(objectInUseError, verificationError);
    }
    throw verificationError;
  }
};

const handleObjectInUseDropError = async (
  maintenanceClient: Client,
  databaseName: string,
  expectedIdentity: DatabaseIdentity,
  deadline: number,
  onOriginalRemoved: () => void,
  objectInUseError: unknown
): Promise<"removed" | "retry"> => {
  const connectionCount = await runWithObjectInUseDiagnostic(
    objectInUseError,
    () =>
      readActiveClientConnectionCount(
        maintenanceClient,
        expectedIdentity.databaseOid,
        deadline
      )
  );
  const stillOwned = await runWithObjectInUseDiagnostic(objectInUseError, () =>
    confirmOwnedDatabaseIdentity(
      maintenanceClient,
      databaseName,
      expectedIdentity,
      deadline,
      onOriginalRemoved
    )
  );
  if (!stillOwned) return "removed";
  if (connectionCount === 0) throw objectInUseError;

  try {
    await runBeforeDeadline(deadline, () =>
      pause(DATABASE_DROP_POLL_MILLISECONDS)
    );
  } catch (pauseError) {
    throw retainObjectInUseDiagnostic(objectInUseError, pauseError);
  }
  return "retry";
};

const dropDatabaseWhenIdle = async (
  maintenanceClient: Client,
  databaseName: string,
  expectedIdentity: DatabaseIdentity,
  deadline: number,
  onOriginalRemoved: () => void
): Promise<unknown | undefined> => {
  let objectInUseError: unknown | undefined;

  while (true) {
    const owned = await runWithObjectInUseDiagnostic(objectInUseError, () =>
      confirmOwnedDatabaseIdentity(
        maintenanceClient,
        databaseName,
        expectedIdentity,
        deadline,
        onOriginalRemoved
      )
    );
    if (!owned) return objectInUseError;

    await runWithObjectInUseDiagnostic(objectInUseError, () =>
      assertNoPreparedTransactions(maintenanceClient, databaseName, deadline)
    );
    await runWithObjectInUseDiagnostic(objectInUseError, () =>
      queryRowsBeforeDeadline(
        maintenanceClient,
        deadline,
        "SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE datid = $1::oid AND usesysid = $2::oid AND backend_type = 'client backend' AND pid <> pg_backend_pid()",
        [expectedIdentity.databaseOid, expectedIdentity.ownerOid]
      )
    );

    const ownedImmediatelyBeforeDrop = await runWithObjectInUseDiagnostic(
      objectInUseError,
      () =>
        confirmOwnedDatabaseIdentity(
          maintenanceClient,
          databaseName,
          expectedIdentity,
          deadline,
          onOriginalRemoved
        )
    );
    if (!ownedImmediatelyBeforeDrop) return objectInUseError;

    try {
      await queryRowsBeforeDeadline(
        maintenanceClient,
        deadline,
        `DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)}`
      );
    } catch (dropError) {
      if (!hasPostgresErrorCode(dropError, "55006")) {
        if (objectInUseError !== undefined) {
          throw retainObjectInUseDiagnostic(objectInUseError, dropError);
        }
        throw dropError;
      }
      objectInUseError = dropError;
      const outcome = await handleObjectInUseDropError(
        maintenanceClient,
        databaseName,
        expectedIdentity,
        deadline,
        onOriginalRemoved,
        objectInUseError
      );
      if (outcome === "removed") return objectInUseError;
      continue;
    }

    await verifyDatabaseDroppedFromCatalog(
      maintenanceClient,
      expectedIdentity.databaseOid,
      deadline,
      objectInUseError
    );
    onOriginalRemoved();
    return objectInUseError;
  }
};

export const dropAndVerifyDatabase = async (
  maintenanceConfig: ClientConfig,
  databaseName: string,
  expectedIdentity: DatabaseIdentity,
  deadline = performance.now() + DATABASE_DROP_TIMEOUT_MILLISECONDS,
  onOriginalRemoved: () => void = () => undefined
): Promise<void> => {
  if (!databaseName.startsWith(TEST_DATABASE_PREFIX)) {
    throw new Error(
      "Refusing to drop a database not owned by the Postgres test harness"
    );
  }

  const maintenanceClient = new Client({
    ...maintenanceConfig,
    connectionTimeoutMillis: DATABASE_DROP_TIMEOUT_MILLISECONDS,
    query_timeout: DATABASE_DROP_TIMEOUT_MILLISECONDS,
    statement_timeout: DATABASE_DROP_TIMEOUT_MILLISECONDS,
  });
  const cleanupErrors: unknown[] = [];
  let lockHeld = false;
  let objectInUseError: unknown | undefined;

  try {
    await runBeforeDeadline(deadline, () => maintenanceClient.connect());
    await acquireDatabaseNameLock(maintenanceClient, databaseName, deadline);
    lockHeld = true;
    objectInUseError = await dropDatabaseWhenIdle(
      maintenanceClient,
      databaseName,
      expectedIdentity,
      deadline,
      onOriginalRemoved
    );
  } catch (cleanupError) {
    if (cleanupError instanceof AggregateError) {
      cleanupErrors.push(...cleanupError.errors);
    } else {
      cleanupErrors.push(cleanupError);
    }
  }

  if (lockHeld) {
    try {
      await releaseDatabaseNameLock(maintenanceClient, databaseName, deadline);
    } catch (releaseError) {
      if (objectInUseError !== undefined) {
        cleanupErrors.push(objectInUseError);
        objectInUseError = undefined;
      }
      if (releaseError instanceof AggregateError) {
        cleanupErrors.push(...releaseError.errors);
      } else {
        cleanupErrors.push(releaseError);
      }
    }
  }

  const closePromise = maintenanceClient.end();
  void closePromise.catch(() => undefined);
  try {
    await runBeforeDeadline(deadline, () => closePromise);
  } catch (closeError) {
    if (objectInUseError !== undefined) {
      cleanupErrors.push(objectInUseError);
      objectInUseError = undefined;
    }
    cleanupErrors.push(closeError);
  }

  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      "Postgres test database cleanup failed"
    );
  }
};

export const throwPrimaryWithCleanup = (
  primaryError: unknown,
  cleanupErrors: unknown[]
): never => {
  if (cleanupErrors.length === 0) {
    throw primaryError;
  }

  throw new AggregateError(
    [primaryError, ...cleanupErrors],
    "Postgres test database operation and cleanup both failed"
  );
};

export const isDuplicateDatabaseError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }

  if (error.code === "42P04") return true;

  return (
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "pg_database_datname_index"
  );
};
