// What: Fetch-native auth route bridge normalizing signup, password-reset and inactive-account responses.
// Used by: packages/auth/src/server.ts.
import { AUTHORIZATION_ERROR_CODES } from "../types.ts";
import {
  type DarkFactoryAuth,
  PASSWORD_RESET_DELIVERY_ERROR_CODE,
  sessionUserStatus,
} from "./auth-factory.ts";
import {
  isJsonResponse,
  parseAuthenticationJson,
  sanitizeParsedTokenResponse,
  sanitizeTokenResponse,
} from "./session.ts";

const SAFE_RESET_RESPONSE = {
  status: true,
  message:
    "If this email exists in our system, check your email for the reset link",
} as const;
const SAFE_SIGN_UP_RESPONSE = {
  status: true,
  message:
    "If this email can be registered, check your email for a verification link",
} as const;
const SIGN_UP_RESPONSE_FLOOR_MILLISECONDS = 250;
const DUPLICATE_SIGN_UP_ERROR_CODE = "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL";

const isResetRequest = (request: Request): boolean => {
  return (
    request.method === "POST" &&
    new URL(request.url).pathname.endsWith("/api/auth/request-password-reset")
  );
};

const isSignUpRequest = (request: Request): boolean => {
  return (
    request.method === "POST" &&
    new URL(request.url).pathname.endsWith("/api/auth/sign-up/email")
  );
};

const isGetSessionRequest = (request: Request): boolean => {
  return (
    request.method === "GET" &&
    new URL(request.url).pathname === "/api/auth/get-session"
  );
};

const hasJsonErrorCode = async (
  response: Response,
  code: string
): Promise<boolean> => {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return false;
  try {
    const body = (await response.clone().json()) as { code?: unknown };
    return body.code === code;
  } catch {
    return false;
  }
};

const normalizeSignUpResponse = async (
  response: Response,
  startedAt: number
): Promise<Response> => {
  const accepted =
    response.status === 200 ||
    (response.status === 422 &&
      (await hasJsonErrorCode(response, DUPLICATE_SIGN_UP_ERROR_CODE)));
  if (!accepted) return response;

  const remaining =
    SIGN_UP_RESPONSE_FLOOR_MILLISECONDS - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
  return Response.json(SAFE_SIGN_UP_RESPONSE, {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
};

const isDeliveryFailure = async (
  response: Response,
  code: string
): Promise<boolean> => {
  if (response.status !== 503) return false;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return false;
  const body = (await response.clone().json()) as { code?: unknown };
  return body.code === code;
};

const isStatusGateExempt = (request: Request): boolean => {
  const path = new URL(request.url).pathname;
  return (
    path.endsWith("/api/auth/ok") ||
    path.endsWith("/api/auth/sign-up/email") ||
    path.endsWith("/api/auth/sign-in/email") ||
    path.endsWith("/api/auth/sign-out") ||
    path.endsWith("/api/auth/request-password-reset") ||
    path.endsWith("/api/auth/send-verification-email") ||
    path.endsWith("/api/auth/verify-email") ||
    path.endsWith("/api/auth/reset-password") ||
    path.includes("/api/auth/reset-password/")
  );
};

const inactiveStatusResponse = (status: unknown): Response | undefined => {
  if (status === "active") return undefined;
  const code =
    status === "suspended"
      ? AUTHORIZATION_ERROR_CODES.ACCOUNT_SUSPENDED
      : status === "deactivated"
        ? AUTHORIZATION_ERROR_CODES.ACCOUNT_DEACTIVATED
        : AUTHORIZATION_ERROR_CODES.FORBIDDEN;
  return Response.json(
    { code, message: "Account is unavailable" },
    { status: 403 }
  );
};

const inactiveSessionResponse = async (
  auth: DarkFactoryAuth,
  request: Request
): Promise<Response | undefined> => {
  if (isStatusGateExempt(request)) return undefined;
  const session = await auth.api.getSession({ headers: request.headers });
  if (session === null) return undefined;
  return inactiveStatusResponse(sessionUserStatus(session));
};

const sanitizeGetSessionResponse = async (
  response: Response
): Promise<Response> => {
  if (!response.ok) return await sanitizeTokenResponse(response);
  const body = await response.clone().text();
  if (body.trim().length === 0) return response;
  if (!isJsonResponse(response)) {
    throw new Error("Authentication JSON response is malformed");
  }

  const session = parseAuthenticationJson(body);
  if (session !== null) {
    const inactiveResponse = inactiveStatusResponse(sessionUserStatus(session));
    if (inactiveResponse) return inactiveResponse;
  }
  return sanitizeParsedTokenResponse(response, session);
};

/** Fetch-native route bridge. It normalizes signup and reset responses so
 * public requests do not become account-existence or provider-availability
 * oracles. Verification delivery is scheduled independently. */
export const createAuthHandler = (
  auth: DarkFactoryAuth
): ((request: Request) => Promise<Response>) => {
  return async (request) => {
    const signUpStartedAt = isSignUpRequest(request) ? Date.now() : undefined;
    if (isGetSessionRequest(request)) {
      return await sanitizeGetSessionResponse(await auth.handler(request));
    }
    const inactiveResponse = await inactiveSessionResponse(auth, request);
    if (inactiveResponse) return inactiveResponse;
    let response = await auth.handler(request);
    if (signUpStartedAt !== undefined) {
      response = await normalizeSignUpResponse(response, signUpStartedAt);
    }
    if (
      isResetRequest(request) &&
      (response.ok ||
        (await isDeliveryFailure(response, PASSWORD_RESET_DELIVERY_ERROR_CODE)))
    ) {
      response = Response.json(SAFE_RESET_RESPONSE, {
        status: 200,
        headers: { "cache-control": "no-store" },
      });
    }
    return await sanitizeTokenResponse(response);
  };
};
