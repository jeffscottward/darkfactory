// What: Creates and drops isolated Postgres test databases; only local hosts and the test maintenance DB allowed.
// Used by: Integration tests via createPostgresTestDatabase / dropPostgresTestDatabase.
// See: docs/debugging.md#symptom--where-to-look; docs/testing.md#integration-tests.
import { randomUUID } from "node:crypto";
import { Client, type ClientConfig, type QueryResultRow } from "pg";
import {
  acquireDatabaseNameLock,
  cleanupDeadlineError,
  PostgresCleanupDeadlineError,
  runBeforeDeadline,
  assertPostgresOid,
  type DatabaseIdentity,
  dropAndVerifyDatabase,
  isDuplicateDatabaseError,
  queryWithClient,
  readCatalogDatabaseIdentity,
  readConnectedDatabaseIdentity,
  releaseDatabaseNameLock,
  throwPrimaryWithCleanup,
} from "./postgres/admin.ts";
import {
  DATABASE_DROP_TIMEOUT_MILLISECONDS,
  DATABASE_NAME_LOCK_WAIT_MILLISECONDS,
} from "./postgres/constants.ts";
import {
  createDatabaseName,
  createIsolatedUrl,
  normalizeRunId,
  quoteIdentifier,
  TEST_MAINTENANCE_DATABASE,
  TEST_RUNNER_ROLE,
  validateSourceDatabaseUrl,
} from "./postgres/url.ts";

export type PostgresTestConnection = Readonly<{
  query: <Row extends QueryResultRow = QueryResultRow>(
    statement: string,
    values?: unknown[]
  ) => Promise<readonly Row[]>;
  waitForTermination: () => Promise<Error>;
  waitForClose: () => Promise<void>;
  close: () => Promise<void>;
}>;

export type PostgresTestDatabase = Readonly<{
  databaseUrl: string;
  databaseName: string;
  runId: string;
  query: <Row extends QueryResultRow = QueryResultRow>(
    statement: string,
    values?: unknown[]
  ) => Promise<readonly Row[]>;
  openConnection: () => Promise<PostgresTestConnection>;
}>;

export type CreatePostgresTestDatabaseOptions = Readonly<{
  databaseUrl?: string;
  runId?: string;
}>;

interface TestDatabaseState {
  cleanupPromise?: Promise<void>;
  client: Client;
  databaseName: string;
  identity: DatabaseIdentity;
  generation: number;
  isolatedConfig: ClientConfig;
  maintenanceConfig: ClientConfig;
  pendingOpens: Set<Promise<void>>;
}

const activeDatabases = new WeakMap<PostgresTestDatabase, TestDatabaseState>();
const cleanupPromises = new WeakMap<PostgresTestDatabase, Promise<void>>();

const assertRunnerRolePrivileges = async (
  maintenanceClient: Client
): Promise<number> => {
  const roleResult = await maintenanceClient.query<{
    role_oid: number;
    role_name: string;
    database_name: string;
    can_create_database: boolean;
    can_create_role: boolean;
    can_replicate: boolean;
    bypasses_rls: boolean;
    can_signal_backends: boolean;
    is_superuser: boolean;
  }>(
    "SELECT oid AS role_oid, current_user AS role_name, current_database() AS database_name, rolcreatedb AS can_create_database, rolcreaterole AS can_create_role, rolreplication AS can_replicate, rolbypassrls AS bypasses_rls, pg_has_role(current_user, 'pg_signal_backend', 'MEMBER') AS can_signal_backends, rolsuper AS is_superuser FROM pg_roles WHERE rolname = current_user"
  );
  const role = roleResult.rows[0];
  if (
    role === undefined ||
    !Number.isSafeInteger(role.role_oid) ||
    role.role_oid <= 0 ||
    role.role_name !== TEST_RUNNER_ROLE ||
    role.database_name !== TEST_MAINTENANCE_DATABASE ||
    !role.can_create_database ||
    role.can_create_role ||
    role.can_replicate ||
    role.bypasses_rls ||
    role.can_signal_backends ||
    role.is_superuser
  ) {
    throw new Error(
      "Postgres test lifecycle requires the dedicated CREATEDB-only test role"
    );
  }
  return role.role_oid;
};

const createIsolatedDatabase = async (
  maintenanceClient: Client,
  databaseName: string,
  runId: string,
  roleOid: number
): Promise<DatabaseIdentity> => {
  try {
    await maintenanceClient.query(
      `CREATE DATABASE ${quoteIdentifier(databaseName)}`
    );
    const identityResult = await maintenanceClient.query<{
      database_oid: number;
      owner_oid: number;
    }>(
      "SELECT oid AS database_oid, datdba AS owner_oid FROM pg_database WHERE datname = $1",
      [databaseName]
    );
    const identity = identityResult.rows[0];
    if (identity === undefined) {
      throw new Error(
        "Postgres test database identity was unavailable after creation"
      );
    }
    const databaseOid = assertPostgresOid(
      identity.database_oid,
      "database OID"
    );
    const ownerOid = assertPostgresOid(
      identity.owner_oid,
      "database owner OID"
    );
    if (ownerOid !== roleOid) {
      throw new Error(
        "Postgres test database owner did not match the creating role"
      );
    }
    return { databaseOid, ownerOid };
  } catch (createError) {
    if (isDuplicateDatabaseError(createError)) {
      throw new Error(`Postgres test database runId collision: ${runId}`);
    }
    throw createError;
  }
};

const assertConnectionIdentityMatches = (
  database: PostgresTestDatabase,
  state: TestDatabaseState,
  observed: DatabaseIdentity | undefined
): void => {
  if (
    observed === undefined ||
    observed.databaseOid !== state.identity.databaseOid
  ) {
    activeDatabases.delete(database);
    throw new Error(
      "Cannot open a connection because the Postgres test database identity changed"
    );
  }
  if (observed.ownerOid !== state.identity.ownerOid) {
    throw new Error(
      "Cannot open a connection because the Postgres test database owner changed"
    );
  }
};

const cleanupFailedConnectionOpen = async (
  openError: unknown,
  resources: Readonly<{
    client: Client;
    lifecycleClient: Client;
    databaseName: string;
    targetConnectStarted: boolean;
    lockHeld: boolean;
    lifecycleConnectStarted: boolean;
    lifecycleEndStarted: boolean;
  }>
): Promise<never> => {
  const cleanupErrors: unknown[] = [];
  if (resources.targetConnectStarted) {
    try {
      await resources.client.end();
    } catch (closeError) {
      cleanupErrors.push(closeError);
    }
  }
  if (resources.lockHeld) {
    try {
      await releaseDatabaseNameLock(
        resources.lifecycleClient,
        resources.databaseName
      );
    } catch (releaseError) {
      cleanupErrors.push(releaseError);
    }
  }
  if (resources.lifecycleConnectStarted && !resources.lifecycleEndStarted) {
    try {
      await resources.lifecycleClient.end();
    } catch (closeError) {
      cleanupErrors.push(closeError);
    }
  }
  return throwPrimaryWithCleanup(openError, cleanupErrors);
};

export const postgresTestDatabaseUrl = (
  options: Readonly<{ databaseUrl?: string; runId: string }>
): string => {
  const validatedUrl = validateSourceDatabaseUrl(options.databaseUrl);
  return createIsolatedUrl(
    validatedUrl.parsedUrl,
    createDatabaseName(options.runId)
  );
};

export const createPostgresTestDatabase = async (
  options: CreatePostgresTestDatabaseOptions = {}
): Promise<PostgresTestDatabase> => {
  const validatedUrl = validateSourceDatabaseUrl(options.databaseUrl);
  const runId = normalizeRunId(
    options.runId ??
      `${randomUUID()}_${process.pid}_${process.env["VITEST_POOL_ID"] ?? "0"}`
  );
  const databaseName = createDatabaseName(runId);
  const maintenanceConfig = validatedUrl.clientConfig;
  const isolatedConfig: ClientConfig = {
    ...maintenanceConfig,
    database: databaseName,
  };
  const maintenanceClient = new Client({
    ...maintenanceConfig,
    query_timeout: DATABASE_NAME_LOCK_WAIT_MILLISECONDS,
    statement_timeout: DATABASE_NAME_LOCK_WAIT_MILLISECONDS,
    lock_timeout: DATABASE_NAME_LOCK_WAIT_MILLISECONDS,
  });
  let databaseIdentity: DatabaseIdentity | undefined;
  let isolatedClient: Client | undefined;

  try {
    await maintenanceClient.connect();
    const roleOid = await assertRunnerRolePrivileges(maintenanceClient);
    await acquireDatabaseNameLock(maintenanceClient, databaseName);
    databaseIdentity = await createIsolatedDatabase(
      maintenanceClient,
      databaseName,
      runId,
      roleOid
    );

    isolatedClient = new Client(isolatedConfig);
    await isolatedClient.connect();
    await releaseDatabaseNameLock(maintenanceClient, databaseName);
    await maintenanceClient.end();

    let database: PostgresTestDatabase;
    const openConnection = async (): Promise<PostgresTestConnection> => {
      const state = activeDatabases.get(database);
      if (state === undefined) {
        throw new Error(
          "Cannot open a connection to a dropped Postgres test database"
        );
      }
      if (state.cleanupPromise !== undefined) {
        throw new Error(
          "Cannot open a connection while Postgres test database cleanup is in progress"
        );
      }
      if (state.generation !== 0) {
        throw new Error(
          "Cannot open a connection after Postgres test database cleanup has started"
        );
      }
      const assertConnectionMayBeUsed = (): void => {
        const currentState = activeDatabases.get(database);
        if (currentState !== state) {
          throw new Error(
            "Cannot use a connection to a dropped Postgres test database"
          );
        }
        if (currentState.cleanupPromise !== undefined) {
          throw new Error(
            "Cannot use a connection while Postgres test database cleanup is in progress"
          );
        }
        if (currentState.generation !== 0) {
          throw new Error(
            "Cannot use a connection after Postgres test database cleanup has started"
          );
        }
      };
      const lifecycleClient = new Client(state.maintenanceConfig);
      const client = new Client(state.isolatedConfig);
      let lifecycleConnectStarted = false;
      let lifecycleEndStarted = false;
      let lockHeld = false;
      let targetConnectStarted = false;
      let resolveTermination!: (error: Error) => void;
      const termination = new Promise<Error>((resolve) => {
        resolveTermination = resolve;
      });
      const closed = new Promise<void>((resolve) => {
        return client.once("end", resolve);
      });
      client.on("error", (error) => {
        return resolveTermination(error);
      });

      const openingPromise = (async (): Promise<PostgresTestConnection> => {
        try {
          lifecycleConnectStarted = true;
          await lifecycleClient.connect();
          await acquireDatabaseNameLock(lifecycleClient, state.databaseName);
          lockHeld = true;
          assertConnectionMayBeUsed();
          const catalogIdentity = await readCatalogDatabaseIdentity(
            lifecycleClient,
            state.databaseName
          );
          assertConnectionIdentityMatches(database, state, catalogIdentity);

          targetConnectStarted = true;
          await client.connect();
          const connectedIdentity = await readConnectedDatabaseIdentity(client);
          assertConnectionIdentityMatches(database, state, connectedIdentity);
          assertConnectionMayBeUsed();
          await releaseDatabaseNameLock(lifecycleClient, state.databaseName);
          lockHeld = false;
          lifecycleEndStarted = true;
          await lifecycleClient.end();
          assertConnectionMayBeUsed();

          return Object.freeze({
            query: async <Row extends QueryResultRow = QueryResultRow>(
              statement: string,
              values?: unknown[]
            ): Promise<readonly Row[]> => {
              assertConnectionMayBeUsed();
              return await queryWithClient<Row>(client, statement, values);
            },
            waitForTermination: () => termination,
            waitForClose: () => closed,
            close: () => client.end(),
          });
        } catch (openError) {
          return await cleanupFailedConnectionOpen(openError, {
            client,
            lifecycleClient,
            databaseName: state.databaseName,
            targetConnectStarted,
            lockHeld,
            lifecycleConnectStarted,
            lifecycleEndStarted,
          });
        }
      })();
      let resolveOpeningSettled!: () => void;
      const openingSettled = new Promise<void>((resolve) => {
        resolveOpeningSettled = resolve;
      });
      state.pendingOpens.add(openingSettled);
      try {
        const connection = await openingPromise;
        try {
          assertConnectionMayBeUsed();
        } catch (stateError) {
          const closeErrors: unknown[] = [];
          try {
            await connection.close();
          } catch (closeError) {
            closeErrors.push(closeError);
          }
          throwPrimaryWithCleanup(stateError, closeErrors);
        }
        return connection;
      } finally {
        state.pendingOpens.delete(openingSettled);
        resolveOpeningSettled();
      }
    };

    const query = async <Row extends QueryResultRow = QueryResultRow>(
      statement: string,
      values?: unknown[]
    ): Promise<readonly Row[]> => {
      const state = activeDatabases.get(database);
      if (state === undefined) {
        throw new Error("Cannot query a dropped Postgres test database");
      }
      if (state.cleanupPromise !== undefined) {
        throw new Error(
          "Cannot query while Postgres test database cleanup is in progress"
        );
      }
      if (state.generation !== 0) {
        throw new Error(
          "Cannot query after Postgres test database cleanup has started"
        );
      }
      return await queryWithClient<Row>(
        isolatedClient as Client,
        statement,
        values
      );
    };

    database = Object.freeze({
      databaseUrl: createIsolatedUrl(validatedUrl.parsedUrl, databaseName),
      databaseName,
      runId,
      query,
      openConnection,
    });

    activeDatabases.set(database, {
      client: isolatedClient,
      databaseName,
      generation: 0,
      identity: databaseIdentity,
      isolatedConfig,
      maintenanceConfig,
      pendingOpens: new Set(),
    });

    return database;
  } catch (primaryError) {
    const cleanupErrors: unknown[] = [];

    if (isolatedClient !== undefined) {
      try {
        await isolatedClient.end();
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
    }

    try {
      await maintenanceClient.end();
    } catch (closeError) {
      cleanupErrors.push(closeError);
    }

    if (databaseIdentity !== undefined) {
      try {
        await dropAndVerifyDatabase(
          maintenanceConfig,
          databaseName,
          databaseIdentity
        );
      } catch (dropError) {
        cleanupErrors.push(dropError);
      }
    }

    return throwPrimaryWithCleanup(primaryError, cleanupErrors);
  }
};

const dropOwnedPostgresTestDatabase = async (
  database: PostgresTestDatabase,
  state: TestDatabaseState
): Promise<void> => {
  const cleanupErrors: unknown[] = [];
  const deadline = performance.now() + DATABASE_DROP_TIMEOUT_MILLISECONDS;

  try {
    await runBeforeDeadline(deadline, () => state.client.end());
  } catch (closeError) {
    cleanupErrors.push(closeError);
  }

  let pendingOpensSettled = true;
  const pendingOpens = [...state.pendingOpens];
  if (pendingOpens.length > 0) {
    try {
      await runBeforeDeadline(deadline, async () => {
        return await Promise.all(pendingOpens);
      });
    } catch (pendingOpenError) {
      pendingOpensSettled = false;
      cleanupErrors.push(pendingOpenError);
    }
  }

  if (!pendingOpensSettled || performance.now() >= deadline) {
    if (
      !cleanupErrors.some(
        (error) => error instanceof PostgresCleanupDeadlineError
      )
    )
      cleanupErrors.push(cleanupDeadlineError());
  } else {
    try {
      await dropAndVerifyDatabase(
        state.maintenanceConfig,
        state.databaseName,
        state.identity,
        deadline,
        () => activeDatabases.delete(database)
      );
    } catch (dropError) {
      if (dropError instanceof AggregateError) {
        cleanupErrors.push(...dropError.errors);
      } else {
        cleanupErrors.push(dropError);
      }
    }
  }

  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      "Postgres test database cleanup failed"
    );
  }
};

export const dropPostgresTestDatabase = (
  database: PostgresTestDatabase
): Promise<void> => {
  const cleanupInProgress = cleanupPromises.get(database);
  if (cleanupInProgress !== undefined) return cleanupInProgress;

  const state = activeDatabases.get(database);
  if (state === undefined) {
    return Promise.reject(
      new Error("Refusing to drop an unowned or already-dropped test database")
    );
  }

  state.generation += 1;
  const cleanupPromise = dropOwnedPostgresTestDatabase(database, state)
    .catch((error) => {
      Reflect.deleteProperty(state, "cleanupPromise");
      throw error;
    })
    .finally(() => {
      return cleanupPromises.delete(database);
    });
  cleanupPromises.set(database, cleanupPromise);
  state.cleanupPromise = cleanupPromise;
  return cleanupPromise;
};
