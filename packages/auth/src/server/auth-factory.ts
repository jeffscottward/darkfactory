// What: Better Auth factory (createAuth) with Drizzle adapter, rate limits, email hooks and active-user gate.
// Used by: packages/auth/src/server.ts, packages/auth/src/server/session.ts, packages/auth/src/server/handler.ts.
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
// biome-ignore lint/performance/noNamespaceImport: Drizzle consumes the complete schema module object as its relational schema.
import * as databaseSchema from "@darkfactory/db/schema";
import { USER_ROLES, USER_STATUSES, users } from "@darkfactory/db/schema";
import type { Database } from "@darkfactory/db/server";
import type { EmailPort } from "@darkfactory/email";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { eq } from "drizzle-orm";
import { createAtomicAuthRateLimitStorage } from "../rate-limit-storage.ts";
import { AUTH_BASE_URL, AUTHORIZATION_ERROR_CODES } from "../types.ts";
import {
  ensureUserResources,
  type ProvisionableUser,
  supportsTransactions,
} from "./provisioning.ts";

const DEFAULT_RESET_PASSWORD_EXPIRES_IN_SECONDS = 60 * 60;
const DEFAULT_VERIFICATION_EMAIL_EXPIRES_IN_SECONDS = 60 * 60;
const MIN_VERIFICATION_EMAIL_EXPIRES_IN_SECONDS = 60;
const MAX_VERIFICATION_EMAIL_EXPIRES_IN_SECONDS = 24 * 60 * 60;
const DEFAULT_VERIFICATION_RATE_LIMIT_MAX = 5;
const DEFAULT_SIGN_IN_RATE_LIMIT_MAX = 10;

export const PASSWORD_RESET_DELIVERY_ERROR_CODE =
  "PASSWORD_RESET_DELIVERY_FAILED" as const;
export const EMAIL_VERIFICATION_DELIVERY_ERROR_CODE =
  "EMAIL_VERIFICATION_DELIVERY_FAILED" as const;

const emailVerificationDeliveryError = (): APIError => {
  return new APIError("SERVICE_UNAVAILABLE", {
    code: EMAIL_VERIFICATION_DELIVERY_ERROR_CODE,
    message: "Email verification delivery is unavailable",
  });
};

export type AuthFactoryOptions = Readonly<{
  database: Database;
  secret: string;
  email: EmailPort;
  baseURL?: string;
  scheduleBackgroundTask: (task: Promise<unknown>) => void;
  trustedOrigins?: readonly string[];
  resetPasswordTokenExpiresInSeconds?: number;
  verificationEmailTokenExpiresInSeconds?: number;
  resetRateLimitMax?: number;
  verificationRateLimitMax?: number;
  signInRateLimitMax?: number;
  rateLimitEnabled?: boolean;
  generateId?: (options: {
    model: string;
    size?: number | undefined;
  }) => string;
}>;

const resetExpiry = (options: AuthFactoryOptions): number => {
  const seconds =
    options.resetPasswordTokenExpiresInSeconds ??
    DEFAULT_RESET_PASSWORD_EXPIRES_IN_SECONDS;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds % 60 !== 0) {
    throw new RangeError(
      "resetPasswordTokenExpiresInSeconds must be a positive whole-minute integer"
    );
  }
  return seconds;
};

const verificationExpiry = (options: AuthFactoryOptions): number => {
  const seconds =
    options.verificationEmailTokenExpiresInSeconds ??
    DEFAULT_VERIFICATION_EMAIL_EXPIRES_IN_SECONDS;
  if (
    !Number.isInteger(seconds) ||
    seconds < MIN_VERIFICATION_EMAIL_EXPIRES_IN_SECONDS ||
    seconds > MAX_VERIFICATION_EMAIL_EXPIRES_IN_SECONDS ||
    seconds % 60 !== 0
  ) {
    throw new RangeError(
      "verificationEmailTokenExpiresInSeconds must be a whole-minute integer from 60 to 86400"
    );
  }
  return seconds;
};

const verificationRateLimitMax = (options: AuthFactoryOptions): number => {
  const max =
    options.verificationRateLimitMax ?? DEFAULT_VERIFICATION_RATE_LIMIT_MAX;
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new RangeError("verificationRateLimitMax must be a positive integer");
  }
  return max;
};

const signInRateLimitMax = (options: AuthFactoryOptions): number => {
  const max = options.signInRateLimitMax ?? DEFAULT_SIGN_IN_RATE_LIMIT_MAX;
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new RangeError("signInRateLimitMax must be a positive integer");
  }
  return max;
};
export const trustedOrigins = (
  baseURL: string,
  configured?: readonly string[]
): string[] => {
  return [...new Set([baseURL, ...(configured ?? [])])];
};

const NORMALIZED_EMAIL_PATHS = new Set([
  "/sign-up/email",
  "/sign-in/email",
  "/request-password-reset",
  "/send-verification-email",
]);

/**
 * Creates or repairs application-owned rows without overwriting member choices.
 * The Better Auth user-create after-hook runs after Better Auth's transaction has
 * committed. This separate application transaction is deliberately idempotent;
 * it is reliable and repairable, but does not claim cross-table signup atomicity.
 */

const inactiveStatusError = (status: unknown): APIError | undefined => {
  if (status === "active") return undefined;
  const code =
    status === "suspended"
      ? AUTHORIZATION_ERROR_CODES.ACCOUNT_SUSPENDED
      : status === "deactivated"
        ? AUTHORIZATION_ERROR_CODES.ACCOUNT_DEACTIVATED
        : AUTHORIZATION_ERROR_CODES.FORBIDDEN;
  return new APIError("FORBIDDEN", {
    code,
    message: "Account is unavailable",
  });
};

const MISSING_PLAIN_DATA_PROPERTY = Symbol("missing plain-data property");
const INVALID_PLAIN_DATA = Symbol("invalid plain data");

const readPlainDataProperty = (value: unknown, key: PropertyKey): unknown => {
  try {
    if (
      typeof value !== "object" ||
      value === null ||
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return INVALID_PLAIN_DATA;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) {
      return MISSING_PLAIN_DATA_PROPERTY;
    }
    if (!("value" in descriptor)) {
      return INVALID_PLAIN_DATA;
    }
    return descriptor.value;
  } catch {
    return INVALID_PLAIN_DATA;
  }
};

export const sessionUserStatus = (session: unknown): unknown => {
  const user = readPlainDataProperty(session, "user");
  if (user === MISSING_PLAIN_DATA_PROPERTY || user === INVALID_PLAIN_DATA) {
    return INVALID_PLAIN_DATA;
  }
  const status = readPlainDataProperty(user, "status");
  if (status === MISSING_PLAIN_DATA_PROPERTY) {
    return INVALID_PLAIN_DATA;
  }
  return status;
};

const requireActiveUserId = async (
  database: Database,
  userId: string
): Promise<void> => {
  const [user] = await database
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const error = inactiveStatusError(user?.status);
  if (error) throw error;
};

export const createAuth = (options: AuthFactoryOptions) => {
  const baseURL = options.baseURL ?? AUTH_BASE_URL;
  const resetPasswordTokenExpiresInSeconds = resetExpiry(options);
  const verificationEmailTokenExpiresInSeconds = verificationExpiry(options);
  const verificationResendRateLimitMax = verificationRateLimitMax(options);
  const emailSignInRateLimitMax = signInRateLimitMax(options);
  const rateLimitStorage = createAtomicAuthRateLimitStorage(options.database);

  return betterAuth({
    baseURL,
    secret: options.secret,
    trustedOrigins: trustedOrigins(baseURL, options.trustedOrigins),
    database: drizzleAdapter(options.database, {
      provider: "pg",
      schema: databaseSchema,
      transaction: supportsTransactions(options.database),
    }),
    advanced: {
      useSecureCookies: true,
      disableCSRFCheck: false,
      disableOriginCheck: false,
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
      backgroundTasks: {
        handler: options.scheduleBackgroundTask,
      },
      ...(options.generateId
        ? { database: { generateId: options.generateId } }
        : {}),
    },
    hooks: {
      // biome-ignore lint/suspicious/useAwait: async keeps the middleware promise contract so inactive-session errors reject instead of throwing.
      before: createAuthMiddleware(async (context) => {
        if (context.path !== "/sign-out") {
          const currentSession = readPlainDataProperty(
            context.context,
            "session"
          );
          if (
            currentSession !== MISSING_PLAIN_DATA_PROPERTY &&
            currentSession !== undefined &&
            currentSession !== null
          ) {
            const statusError = inactiveStatusError(
              sessionUserStatus(currentSession)
            );
            if (statusError) {
              throw statusError;
            }
          }
        }

        if (!NORMALIZED_EMAIL_PATHS.has(context.path)) return;
        const body = context.body as Record<string, unknown> | undefined;
        if (typeof body?.["email"] !== "string") return;
        const email = body["email"].trim().toLowerCase();
        if (email === body["email"]) return;
        return {
          context: {
            ...context,
            body: { ...body, email },
          },
        };
      }),
      after: createAuthMiddleware(async (context) => {
        if (context.path !== "/sign-in/email") return;
        const signedInUser = (
          context.context as {
            newSession?: { user?: ProvisionableUser } | null;
          }
        ).newSession?.user;
        if (signedInUser) {
          await ensureUserResources(options.database, signedInUser);
        }
      }),
    },
    rateLimit: {
      enabled: options.rateLimitEnabled ?? true,
      storage: "database",
      customStorage: rateLimitStorage,
      window: 60,
      max: 1000,
      customRules: {
        "/request-password-reset": {
          window: 60,
          max: options.resetRateLimitMax ?? 5,
        },
        "/sign-in/email": {
          window: 60,
          max: emailSignInRateLimitMax,
        },
        "/send-verification-email": {
          window: 60,
          max: verificationResendRateLimitMax,
        },
      },
    },
    emailVerification: {
      expiresIn: verificationEmailTokenExpiresInSeconds,
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      sendVerificationEmail: async ({ user, url }) => {
        try {
          const result = await options.email.sendEmailVerification({
            to: user.email,
            recipientName: user.name,
            verificationUrl: url,
            expiresInMinutes: verificationEmailTokenExpiresInSeconds / 60,
          });
          if (result.status === "failed") {
            throw emailVerificationDeliveryError();
          }
          return;
        } catch {
          throw emailVerificationDeliveryError();
        }
      },
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: resetPasswordTokenExpiresInSeconds,
      sendResetPassword: async ({ user, url }) => {
        const result = await options.email.sendPasswordReset({
          to: user.email,
          recipientName: user.name,
          resetUrl: url,
          expiresInMinutes: resetPasswordTokenExpiresInSeconds / 60,
        });
        if (result.status === "failed") {
          throw new APIError("SERVICE_UNAVAILABLE", {
            code: PASSWORD_RESET_DELIVERY_ERROR_CODE,
            message: "Password reset delivery is unavailable",
          });
        }
        return;
      },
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
    session: {
      modelName: "sessions",
    },
    account: {
      modelName: "accounts",
    },
    verification: {
      modelName: "verifications",
      storeIdentifier: "hashed",
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensureUserResources(options.database, user);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            await requireActiveUserId(options.database, session.userId);
          },
        },
      },
    },
  });
};

export type DarkFactoryAuth = ReturnType<typeof createAuth>;
