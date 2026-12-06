// What: Strict test-database URL parsing, host/role/database validation and isolated URL derivation.
// Used by: packages/testkit/src/postgres.ts and packages/testkit/src/postgres/admin.ts.
import { createHash } from "node:crypto";
import type { ClientConfig } from "pg";
import {
  CONNECTION_TIMEOUT_MILLISECONDS,
  LOCK_TIMEOUT_MILLISECONDS,
  STATEMENT_TIMEOUT_MILLISECONDS,
} from "./constants.ts";

export const TEST_DATABASE_PREFIX = "darkfactory_test_";
export const TEST_MAINTENANCE_DATABASE = "darkfactory_test_maintenance";
export const TEST_RUNNER_ROLE = "darkfactory_test_runner";
const DATABASE_NAME_LIMIT = 63;
const RUN_ID_DIGEST_LENGTH = 12;
const UNSAFE_TARGET_PATTERN = /(?:^|[_-])(prod|production|live)(?:$|[_-])/i;
const SAFE_IDENTIFIER_PATTERN = /^[a-z0-9_]+$/;
const SAFE_TEST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const ROUTING_QUERY_PARAMETERS = new Set([
  "database",
  "dbname",
  "host",
  "hostaddr",
  "password",
  "port",
  "service",
  "servicefile",
  "user",
]);

export type ValidatedDatabaseUrl = Readonly<{
  parsedUrl: URL;
  clientConfig: ClientConfig;
}>;

const assertTestEnvironment = (): void => {
  if (process.env["NODE_ENV"] !== "test" && process.env["APP_ENV"] !== "test") {
    throw new Error(
      "Postgres test database lifecycle requires NODE_ENV=test or APP_ENV=test"
    );
  }
};

const decodeUrlComponent = (component: string, fieldName: string): string => {
  try {
    return decodeURIComponent(component);
  } catch {
    throw new TypeError(`DATABASE_URL contains an invalid ${fieldName}`);
  }
};

const normalizeHostname = (hostname: string): string => {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
};

const assertSafeQueryParameters = (parsedUrl: URL): void => {
  for (const parameterName of parsedUrl.searchParams.keys()) {
    if (ROUTING_QUERY_PARAMETERS.has(parameterName.toLowerCase())) {
      throw new Error(
        "Refusing DATABASE_URL connection-routing query parameters"
      );
    }
  }
  const sslMode = parsedUrl.searchParams.get("sslmode");
  if (sslMode !== null && sslMode !== "disable") {
    throw new Error(
      "Local Postgres test DATABASE_URL only supports sslmode=disable"
    );
  }
};

const assertSafeLocalTarget = (
  parsedUrl: URL,
  hostname: string,
  databaseName: string,
  username: string
): void => {
  if (databaseName.length === 0 || username.length === 0) {
    throw new TypeError(
      "DATABASE_URL must name a maintenance database and user"
    );
  }
  if (
    !(
      SAFE_TEST_HOSTS.has(parsedUrl.hostname.toLowerCase()) ||
      SAFE_TEST_HOSTS.has(hostname)
    )
  ) {
    throw new Error(
      "Refusing destructive test database lifecycle for a non-local host"
    );
  }
  if (
    (databaseName.startsWith(TEST_DATABASE_PREFIX) &&
      databaseName !== TEST_MAINTENANCE_DATABASE) ||
    UNSAFE_TARGET_PATTERN.test(databaseName) ||
    UNSAFE_TARGET_PATTERN.test(hostname)
  ) {
    throw new Error(
      "Refusing destructive test database lifecycle for an unsafe DATABASE_URL"
    );
  }
  if (
    databaseName !== TEST_MAINTENANCE_DATABASE ||
    username !== TEST_RUNNER_ROLE
  ) {
    throw new Error(
      "Postgres test lifecycle requires the dedicated darkfactory test runner and maintenance database"
    );
  }
};

const parseDatabaseUrl = (databaseUrl: string): ValidatedDatabaseUrl => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    throw new TypeError("DATABASE_URL must be a valid PostgreSQL URL");
  }

  if (
    parsedUrl.protocol !== "postgres:" &&
    parsedUrl.protocol !== "postgresql:"
  ) {
    throw new TypeError(
      "DATABASE_URL must use the postgres or postgresql protocol"
    );
  }
  assertSafeQueryParameters(parsedUrl);

  const hostname = normalizeHostname(parsedUrl.hostname.toLowerCase());
  if (hostname.length === 0) {
    throw new Error(
      "Postgres test DATABASE_URL must include an explicit local host"
    );
  }
  const databaseName = decodeUrlComponent(
    parsedUrl.pathname.slice(1),
    "database name"
  );
  const username = decodeUrlComponent(parsedUrl.username, "username");
  const password = decodeUrlComponent(parsedUrl.password, "password");
  assertSafeLocalTarget(parsedUrl, hostname, databaseName, username);

  const parsedPort =
    parsedUrl.port.length === 0 ? 5432 : Number(parsedUrl.port);
  if (
    !Number.isSafeInteger(parsedPort) ||
    parsedPort < 1 ||
    parsedPort > 65_535
  ) {
    throw new TypeError("DATABASE_URL must contain a valid Postgres port");
  }

  return {
    parsedUrl,
    clientConfig: {
      host: hostname,
      port: parsedPort,
      database: databaseName,
      user: username,
      password,
      ssl: false,
      application_name: "darkfactory-testkit",
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MILLISECONDS,
      query_timeout: STATEMENT_TIMEOUT_MILLISECONDS,
      statement_timeout: STATEMENT_TIMEOUT_MILLISECONDS,
      lock_timeout: LOCK_TIMEOUT_MILLISECONDS,
    },
  };
};

export const normalizeRunId = (runId: string): string => {
  if (runId.length > 512) {
    throw new TypeError(
      "Postgres test database runId must not exceed 512 characters"
    );
  }

  const normalizedRunId = runId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (normalizedRunId.length === 0) {
    throw new TypeError(
      "Postgres test database runId must contain a letter or number"
    );
  }

  return normalizedRunId;
};

export const createDatabaseName = (runId: string): string => {
  const normalizedRunId = normalizeRunId(runId);
  const digest = createHash("sha256")
    .update(normalizedRunId)
    .digest("hex")
    .slice(0, RUN_ID_DIGEST_LENGTH);
  const stemLength =
    DATABASE_NAME_LIMIT -
    TEST_DATABASE_PREFIX.length -
    RUN_ID_DIGEST_LENGTH -
    1;
  const databaseName = `${TEST_DATABASE_PREFIX}${normalizedRunId.slice(0, stemLength)}_${digest}`;

  if (!SAFE_IDENTIFIER_PATTERN.test(databaseName)) {
    throw new Error("Generated Postgres test database name is unsafe");
  }

  return databaseName;
};

export const quoteIdentifier = (identifier: string): string => {
  if (!SAFE_IDENTIFIER_PATTERN.test(identifier)) {
    throw new Error(
      "Refusing to execute database lifecycle with an unsafe identifier"
    );
  }

  return `"${identifier}"`;
};

export const createIsolatedUrl = (
  sourceUrl: URL,
  databaseName: string
): string => {
  const isolatedUrl = new URL(sourceUrl);
  isolatedUrl.pathname = `/${databaseName}`;
  isolatedUrl.search = "";
  return isolatedUrl.toString();
};

export const validateSourceDatabaseUrl = (
  databaseUrl: string | undefined
): ValidatedDatabaseUrl => {
  assertTestEnvironment();
  const sourceDatabaseUrl = databaseUrl ?? process.env["DATABASE_URL"];

  if (sourceDatabaseUrl === undefined || sourceDatabaseUrl.length === 0) {
    throw new Error(
      "DATABASE_URL is required for real Postgres integration tests"
    );
  }

  return parseDatabaseUrl(sourceDatabaseUrl);
};

/**
 * Names the database `createPostgresTestDatabase` creates for `runId`, without
 * connecting. The Playwright config hands this URL to a server that starts
 * before its global setup creates the database.
 */
