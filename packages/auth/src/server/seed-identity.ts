// What: Development and test seed identity preparation and idempotent credential synchronization.
// Used by: packages/auth/src/server.ts, packages/db/src/seeds/.
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
// biome-ignore lint/performance/noNamespaceImport: Drizzle consumes the complete schema module object as its relational schema.
import * as databaseSchema from "@darkfactory/db/schema";
import {
  USER_ROLES,
  USER_STATUSES,
  type UserRole,
} from "@darkfactory/db/schema";
import type { Transaction } from "@darkfactory/db/server";
import { betterAuth } from "better-auth";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { AUTH_BASE_URL } from "../types.ts";
import { trustedOrigins } from "./auth-factory.ts";
import { ensureUserResourcesWithExecutor } from "./provisioning.ts";

export type DevelopmentSeedIdentity = Readonly<{
  userId: string;
  accountId: string;
  name: string;
  email: string;
  image: string;
  role: UserRole;
  password: string;
}>;

export type DevelopmentSeedIdentityPreparationOptions = Readonly<{
  environment: string | undefined;
  secret: string;
  baseURL?: string;
  trustedOrigins?: readonly string[];
}>;

export type PreparedDevelopmentSeedIdentity = (
  identity: DevelopmentSeedIdentity,
  exists: boolean,
  database: Transaction
) => Promise<void>;

const createDevelopmentSeedAuth = (
  database: Transaction,
  options: DevelopmentSeedIdentityPreparationOptions
) =>
  betterAuth({
    baseURL: options.baseURL ?? AUTH_BASE_URL,
    secret: options.secret,
    trustedOrigins: trustedOrigins(
      options.baseURL ?? AUTH_BASE_URL,
      options.trustedOrigins
    ),
    database: drizzleAdapter(database, {
      provider: "pg",
      schema: databaseSchema,
      transaction: false,
    }),
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
      requireEmailVerification: true,
    },
    user: {
      modelName: "users",
      additionalFields: {
        role: {
          type: [...USER_ROLES] as ["member", "admin"],
          required: true,
          input: false,
          returned: true,
          defaultValue: "member",
        },
        status: {
          type: [...USER_STATUSES] as ["active", "suspended", "deactivated"],
          required: true,
          input: false,
          returned: true,
          defaultValue: "active",
        },
      },
    },
    session: { modelName: "sessions" },
    account: { modelName: "accounts" },
    verification: { modelName: "verifications", storeIdentifier: "hashed" },
  });

export const developmentSeedCrypto: Readonly<{
  hashPassword: typeof hashPassword;
}> = { hashPassword };

type PreparedSeedEntry = Readonly<{
  identity: DevelopmentSeedIdentity;
  passwordHash: string;
}>;

type SeedAuthContext = Awaited<
  ReturnType<typeof createDevelopmentSeedAuth>["$context"]
>;

const matchesPreparedIdentity = (
  expected: DevelopmentSeedIdentity,
  actual: DevelopmentSeedIdentity
): boolean => {
  return (
    expected.accountId === actual.accountId &&
    expected.name === actual.name &&
    expected.email === actual.email &&
    expected.image === actual.image &&
    expected.role === actual.role &&
    expected.password === actual.password
  );
};

const syncExistingSeedIdentity = async (
  context: SeedAuthContext,
  identity: DevelopmentSeedIdentity,
  passwordHash: string
): Promise<void> => {
  const current = await context.internalAdapter.findUserById(identity.userId);
  if (!current) throw new Error("Seed user is unavailable");
  const currentState = current as typeof current & {
    role: unknown;
    status: unknown;
  };
  if (
    current.name !== identity.name ||
    current.email !== identity.email ||
    current.emailVerified !== true ||
    current.image !== identity.image ||
    currentState.role !== identity.role ||
    currentState.status !== "active"
  ) {
    await context.internalAdapter.updateUser(identity.userId, {
      name: identity.name,
      email: identity.email,
      emailVerified: true,
      image: identity.image,
      role: identity.role,
      status: "active",
    });
  }

  const credential = (
    await context.internalAdapter.findAccounts(identity.userId)
  ).find((account) => {
    return (
      account.id === identity.accountId &&
      account.providerId === "credential" &&
      account.accountId === identity.userId
    );
  });
  if (!credential?.password) {
    throw new Error("Seed credential is unavailable");
  }
  let passwordMatches: boolean;
  try {
    passwordMatches = await verifyPassword({
      hash: credential.password,
      password: identity.password,
    });
  } catch {
    throw new Error("Seed credential is malformed");
  }
  if (!passwordMatches) {
    await context.internalAdapter.updateAccount(credential.id, {
      password: passwordHash,
    });
  }
};

const createSeedIdentity = async (
  context: SeedAuthContext,
  identity: DevelopmentSeedIdentity,
  passwordHash: string
): Promise<void> => {
  // Seed identities are operator-provisioned, so they use Better Auth's
  // "admin" provisioning source rather than a self-service method.
  const created = await context.internalAdapter.createUser(
    {
      id: identity.userId,
      name: identity.name,
      email: identity.email,
      emailVerified: true,
      image: identity.image,
      role: identity.role,
      status: "active",
    },
    { method: "admin" }
  );
  if (created.id !== identity.userId) {
    throw new Error("Seed user received an unexpected identifier");
  }
  const account = await context.internalAdapter.linkAccount({
    id: identity.accountId,
    userId: identity.userId,
    providerId: "credential",
    accountId: identity.userId,
    password: passwordHash,
  });
  if (
    account.id !== identity.accountId ||
    account.userId !== identity.userId ||
    account.providerId !== "credential" ||
    account.accountId !== identity.userId
  ) {
    throw new Error("Seed credential received an unexpected identifier");
  }
};

export const ensureDevelopmentSeedIdentity = async (
  options: DevelopmentSeedIdentityPreparationOptions,
  identities: readonly DevelopmentSeedIdentity[]
): Promise<PreparedDevelopmentSeedIdentity> => {
  if (options.environment !== "development" && options.environment !== "test") {
    throw new Error(
      "Development seed identity setup requires an explicit development or test environment"
    );
  }

  const prepared = new Map<string, PreparedSeedEntry>();
  for (const identity of identities) {
    if (prepared.has(identity.userId)) {
      throw new Error("Development seed identities require unique user IDs");
    }
    prepared.set(identity.userId, {
      identity,
      passwordHash: await developmentSeedCrypto.hashPassword(identity.password),
    });
  }

  let boundDatabase: Transaction | undefined;
  let context: SeedAuthContext | undefined;

  return async (identity, exists, database): Promise<void> => {
    const entry = prepared.get(identity.userId);
    if (!(entry && matchesPreparedIdentity(entry.identity, identity))) {
      throw new Error("Seed identity was not prepared");
    }
    if (boundDatabase !== undefined && boundDatabase !== database) {
      throw new Error("Prepared seed identities require one transaction");
    }
    if (context === undefined) {
      boundDatabase = database;
      context = await createDevelopmentSeedAuth(database, options).$context;
    }

    if (exists) {
      await syncExistingSeedIdentity(context, identity, entry.passwordHash);
    } else {
      await createSeedIdentity(context, identity, entry.passwordHash);
    }

    await ensureUserResourcesWithExecutor(database, {
      id: identity.userId,
      name: identity.name,
    });
  };
};
