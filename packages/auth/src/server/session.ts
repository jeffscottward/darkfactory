// What: Safe session/role extraction and authentication JSON token sanitization.
// Used by: packages/auth/src/server/handler.ts, packages/auth/src/server.ts.
import type { UserRole, UserStatus } from "@darkfactory/db/schema";
import {
  AUTHORIZATION_ERROR_CODES,
  AuthAuthorizationError,
  type SafeAuthSession,
} from "../types.ts";
import type { DarkFactoryAuth } from "./auth-factory.ts";

type AuthSession = NonNullable<
  Awaited<ReturnType<DarkFactoryAuth["api"]["getSession"]>>
>;

const userRole = (value: unknown): UserRole => {
  if (value === "member" || value === "admin") return value;
  throw new TypeError("Auth user has an invalid role");
};

const userStatus = (value: unknown): UserStatus => {
  if (value === "active" || value === "suspended" || value === "deactivated") {
    return value;
  }
  throw new TypeError("Auth user has an invalid status");
};

const safeSession = (value: AuthSession): SafeAuthSession => {
  const extendedUser = value.user as typeof value.user & {
    role?: unknown;
    status?: unknown;
  };
  const role = userRole(extendedUser.role);
  const status = userStatus(extendedUser.status);

  return {
    user: {
      id: value.user.id,
      name: value.user.name,
      email: value.user.email,
      emailVerified: value.user.emailVerified,
      image: value.user.image ?? null,
      createdAt: value.user.createdAt,
      updatedAt: value.user.updatedAt,
      role,
      status,
    },
    session: {
      id: value.session.id,
      userId: value.session.userId,
      expiresAt: value.session.expiresAt,
      createdAt: value.session.createdAt,
      updatedAt: value.session.updatedAt,
      ipAddress: value.session.ipAddress ?? null,
      userAgent: value.session.userAgent ?? null,
    },
    principal: {
      userId: value.user.id,
      role,
      status,
    },
  };
};

const activeSession = (value: AuthSession): SafeAuthSession => {
  const session = safeSession(value);
  if (session.user.status === "suspended") {
    throw new AuthAuthorizationError(
      AUTHORIZATION_ERROR_CODES.ACCOUNT_SUSPENDED,
      403
    );
  }
  if (session.user.status === "deactivated") {
    throw new AuthAuthorizationError(
      AUTHORIZATION_ERROR_CODES.ACCOUNT_DEACTIVATED,
      403
    );
  }
  return session;
};

type SanitizedJson = Readonly<{ value: unknown; changed: boolean }>;

const sanitizeJsonTokens = (value: unknown): SanitizedJson => {
  if (Array.isArray(value)) {
    const entries = value.map(sanitizeJsonTokens);
    return {
      value: entries.map((entry) => entry.value),
      changed: entries.some((entry) => entry.changed),
    };
  }
  if (typeof value !== "object" || value === null) {
    return { value, changed: false };
  }

  const sanitized: Record<string, unknown> = {};
  let changed = false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "token") {
      changed = true;
      continue;
    }
    const entry = sanitizeJsonTokens(child);
    sanitized[key] = entry.value;
    changed ||= entry.changed;
  }
  return { value: sanitized, changed };
};

export const isJsonResponse = (response: Response): boolean => {
  return (
    (response.headers.get("content-type") ?? "")
      .split(";", 1)
      .join("")
      .trim()
      .toLowerCase() === "application/json"
  );
};

export const parseAuthenticationJson = (body: string): unknown => {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error("Authentication JSON response is malformed");
  }
};

export const sanitizeParsedTokenResponse = (
  response: Response,
  parsed: unknown
): Response => {
  const result = sanitizeJsonTokens(parsed);
  if (!result.changed) return response;

  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Response(JSON.stringify(result.value), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

export const sanitizeTokenResponse = async (
  response: Response
): Promise<Response> => {
  if (!isJsonResponse(response)) return response;
  const body = await response.clone().text();
  if (body.trim().length === 0) return response;
  return sanitizeParsedTokenResponse(response, parseAuthenticationJson(body));
};

export const requireSession = async (
  auth: DarkFactoryAuth,
  headers: Headers
): Promise<SafeAuthSession> => {
  const session = await auth.api.getSession({ headers });
  if (!session) {
    throw new AuthAuthorizationError(
      AUTHORIZATION_ERROR_CODES.AUTH_REQUIRED,
      401
    );
  }
  return activeSession(session);
};

export const requireRole = async (
  auth: DarkFactoryAuth,
  headers: Headers,
  role: UserRole
): Promise<SafeAuthSession> => {
  const session = await requireSession(auth, headers);
  if (session.principal.role !== role) {
    throw new AuthAuthorizationError(AUTHORIZATION_ERROR_CODES.FORBIDDEN, 403);
  }
  return session;
};
