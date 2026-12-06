// What: Shared oRPC implementer, authentication/admin middleware and service error/event helpers.
// Used by: packages/api/src/server/routes/*.ts and packages/api/src/server/router.ts.
import {
  AuthAuthorizationError,
  type SafePrincipal,
} from "@darkfactory/auth/server";
import type { SemanticEvent } from "@darkfactory/observability/port";
import { implement } from "@orpc/server";
import { appContract } from "../../contract.ts";
import {
  AccountServiceError,
  type AccountServiceErrorCode,
} from "../account-service.ts";
import type { ApiContext } from "../context.ts";

export const api = implement(appContract).$context<ApiContext>();

export type ServiceErrorFactories<Code extends string> = Record<
  Code,
  (options?: { message?: string }) => Error
>;

type AuthorizationErrorFactories = Readonly<{
  UNAUTHORIZED: (options?: { message?: string }) => Error;
  FORBIDDEN: (options?: { message?: string }) => Error;
}>;

const authorizationErrors = (errors: unknown): AuthorizationErrorFactories => {
  return errors as AuthorizationErrorFactories;
};

export const requireAuthenticated = api.middleware(
  async ({ context, next, errors }) => {
    const authErrors = authorizationErrors(errors);
    try {
      const session = await context.requireSession();
      return next({
        context: {
          principal: session.principal,
          authSession: session,
        },
      });
    } catch (error) {
      if (!(error instanceof AuthAuthorizationError)) throw error;
      if (error.status === 401) {
        throw authErrors.UNAUTHORIZED();
      }
      throw authErrors.FORBIDDEN();
    }
  }
);

export const requireAdmin = api.middleware(
  async ({ context, next, errors }) => {
    const authErrors = authorizationErrors(errors);
    try {
      const session = await context.requireRole("admin");
      return next({ context: { principal: session.principal } });
    } catch (error) {
      if (!(error instanceof AuthAuthorizationError)) throw error;
      if (error.status === 401) {
        throw authErrors.UNAUTHORIZED();
      }
      throw authErrors.FORBIDDEN();
    }
  }
);

export const mapAccountServiceError = (
  error: unknown,
  errors: ServiceErrorFactories<AccountServiceErrorCode>
): never => {
  if (!(error instanceof AccountServiceError)) throw error;
  throw errors[error.code]({ message: error.message });
};

export type AccountMutationEventSpec = Readonly<{
  name:
    | "account.profile.updated"
    | "account.address.created"
    | "account.address.updated"
    | "account.address.removed"
    | "account.address.primary-set"
    | "user-preferences.updated";
  procedure:
    | "account.profile.update"
    | "account.addresses.create"
    | "account.addresses.update"
    | "account.addresses.remove"
    | "account.addresses.setPrimary"
    | "preferences.update";
  action: "update" | "create" | "remove" | "set-primary";
  entityType: "profile" | "address" | "user-preferences";
  entityId?: string;
}>;

export const emitAccountMutationEvent = async (
  context: ApiContext,
  principal: SafePrincipal,
  spec: AccountMutationEventSpec
): Promise<void> => {
  if (context.semanticEvents === undefined) return;
  try {
    const event: SemanticEvent = {
      eventId: crypto.randomUUID(),
      name: spec.name,
      occurredAt: new Date().toISOString(),
      correlation: {
        ...(context.span?.correlation ?? {}),
        requestId: context.requestId,
        actorId: principal.userId,
        route: `/api/orpc/${spec.procedure.replaceAll(".", "/")}`,
        procedure: spec.procedure,
      },
      action: spec.action,
      entityType: spec.entityType,
      ...(spec.entityId === undefined ? {} : { entityId: spec.entityId }),
      outcome: "success",
      source: "api",
      attributes: { actorRole: principal.role },
    };
    await context.semanticEvents.emit(event, {
      ...(context.span === undefined ? {} : { span: context.span }),
      ...(context.waitUntil === undefined
        ? {}
        : { waitUntil: context.waitUntil }),
    });
  } catch {
    // Observability is best-effort and never changes successful account mutations.
  }
};
