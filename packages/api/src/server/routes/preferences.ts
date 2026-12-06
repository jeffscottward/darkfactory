// What: oRPC procedures for user preferences and theme appearance reads/updates.
// Used by: packages/api/src/server/router.ts.
import type { SafePrincipal } from "@darkfactory/auth/server";
import type {
  EventOutcome,
  SemanticEvent,
} from "@darkfactory/observability/port";
import type { ThemePreferenceOutput } from "../../contract.ts";
import { createAccountService } from "../account-service.ts";
import type { ApiContext } from "../context.ts";
import {
  createThemePreferenceService,
  ThemePreferenceServiceError,
  type ThemePreferenceServiceErrorCode,
} from "../service.ts";
import {
  api,
  emitAccountMutationEvent,
  mapAccountServiceError,
  requireAuthenticated,
} from "./shared.ts";

type ThemeExpectedErrorFactories = Record<
  ThemePreferenceServiceErrorCode,
  (options?: { message?: string }) => Error
>;

const mapThemePreferenceServiceError = (
  error: unknown,
  errors: ThemeExpectedErrorFactories
): never => {
  if (!(error instanceof ThemePreferenceServiceError)) throw error;
  throw errors[error.code]({ message: error.message });
};

const emitThemeUpdateEvent = async (
  context: ApiContext,
  principal: SafePrincipal,
  outcome: EventOutcome,
  error?: unknown
): Promise<void> => {
  try {
    if (context.semanticEvents === undefined) return;
    const event: SemanticEvent = {
      eventId: crypto.randomUUID(),
      name: "user-preferences.theme-updated",
      occurredAt: new Date().toISOString(),
      correlation: {
        ...(context.span?.correlation ?? {}),
        requestId: context.requestId,
        actorId: principal.userId,
        route: "/api/orpc/preferences/theme/update",
        procedure: "preferences.theme.update",
      },
      action: "update",
      entityType: "user-preferences",
      outcome,
      source: "api",
      ...(error === undefined
        ? {}
        : {
            errorCategory:
              error instanceof ThemePreferenceServiceError
                ? error.code.toLowerCase()
                : "unexpected",
          }),
      attributes: { actorRole: principal.role },
    };
    await context.semanticEvents.emit(event, {
      ...(context.span === undefined ? {} : { span: context.span }),
      ...(context.waitUntil === undefined
        ? {}
        : { waitUntil: context.waitUntil }),
    });
  } catch {
    // Observability is best-effort and must not affect preference persistence.
  }
};

const runThemeUpdate = async (
  context: ApiContext,
  principal: SafePrincipal,
  operation: () => Promise<ThemePreferenceOutput>
): Promise<ThemePreferenceOutput> => {
  try {
    const preference = await operation();
    await emitThemeUpdateEvent(context, principal, "success");
    return preference;
  } catch (error) {
    await emitThemeUpdateEvent(context, principal, "failure", error);
    throw error;
  }
};

const themeGet = api.preferences.theme.get
  .use(requireAuthenticated)
  .handler(async ({ context, errors }) => {
    try {
      return await createThemePreferenceService(
        context.repositories.userPreferences
      ).get(context.principal);
    } catch (error) {
      return mapThemePreferenceServiceError(error, errors);
    }
  });

const themeUpdate = api.preferences.theme.update
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const service = createThemePreferenceService(
        context.repositories.userPreferences
      );
      const operation = (): Promise<ThemePreferenceOutput> => {
        return service.update(context.principal, input);
      };
      return await runThemeUpdate(context, context.principal, operation);
    } catch (error) {
      return mapThemePreferenceServiceError(error, errors);
    }
  });

const preferencesGet = api.preferences.get
  .use(requireAuthenticated)
  .handler(async ({ context, errors }) => {
    try {
      return await createAccountService(context.repositories).getPreferences(
        context.principal
      );
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const preferencesUpdate = api.preferences.update
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const result = await createAccountService(
        context.repositories
      ).updatePreferences(context.principal, input);
      await emitAccountMutationEvent(context, context.principal, {
        name: "user-preferences.updated",
        procedure: "preferences.update",
        action: "update",
        entityType: "user-preferences",
      });
      return result;
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

export const preferencesRoutes = {
  get: preferencesGet,
  update: preferencesUpdate,
  theme: { get: themeGet, update: themeUpdate },
};
