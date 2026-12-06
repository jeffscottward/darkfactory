// What: oRPC procedures for feature item CRUD, status transitions, archive and admin listing.
// Used by: packages/api/src/server/router.ts.
import type { SafePrincipal } from "@darkfactory/auth/server";
import type { FeatureItem } from "@darkfactory/db/schema";
import type {
  EventOutcome,
  SemanticEvent,
} from "@darkfactory/observability/port";
import type { FeatureItemInput } from "../../contract.ts";
import type { ApiContext } from "../context.ts";
import {
  createFeatureItemService,
  FeatureServiceError,
  type FeatureServiceErrorCode,
} from "../service.ts";
import { api, requireAdmin, requireAuthenticated } from "./shared.ts";

type ExpectedErrorFactories = Record<
  FeatureServiceErrorCode,
  (options?: { message?: string }) => Error
>;

const mapFeatureServiceError = (
  error: unknown,
  errors: ExpectedErrorFactories
): never => {
  if (!(error instanceof FeatureServiceError)) throw error;
  throw errors[error.code]({ message: error.message });
};

const toContractItem = (item: FeatureItem): FeatureItemInput => {
  return item as unknown as FeatureItemInput;
};

export const toContractItems = (items: FeatureItem[]): FeatureItemInput[] => {
  return items as unknown as FeatureItemInput[];
};

const mutationErrorCategory = (error: unknown): string => {
  return error instanceof FeatureServiceError
    ? error.code.toLowerCase()
    : "unexpected";
};

type MutationEventSpec = Readonly<{
  name:
    | "feature-item.created"
    | "feature-item.updated"
    | "feature-item.archived";
  procedure:
    | "featureItems.create"
    | "featureItems.update"
    | "featureItems.changeStatus"
    | "featureItems.archive";
  route:
    | "/api/orpc/featureItems/create"
    | "/api/orpc/featureItems/update"
    | "/api/orpc/featureItems/changeStatus"
    | "/api/orpc/featureItems/archive";
  action: "create" | "update" | "change-status" | "archive";
  entityId?: string;
}>;

const emitMutationEvent = async (
  context: ApiContext,
  principal: SafePrincipal,
  spec: MutationEventSpec,
  outcome: EventOutcome,
  entityId: string | undefined,
  error?: unknown
): Promise<void> => {
  try {
    if (context.semanticEvents === undefined) return;
    const event: SemanticEvent = {
      eventId: crypto.randomUUID(),
      name: spec.name,
      occurredAt: new Date().toISOString(),
      correlation: {
        ...(context.span?.correlation ?? {}),
        requestId: context.requestId,
        actorId: principal.userId,
        route: spec.route,
        procedure: spec.procedure,
      },
      action: spec.action,
      ...(entityId === undefined ? {} : { entityId }),
      entityType: "feature-item",
      outcome,
      source: "api",
      ...(error === undefined
        ? {}
        : { errorCategory: mutationErrorCategory(error) }),
      attributes: { actorRole: principal.role },
    };
    await context.semanticEvents.emit(event, {
      ...(context.span === undefined ? {} : { span: context.span }),
      ...(context.waitUntil === undefined
        ? {}
        : { waitUntil: context.waitUntil }),
    });
  } catch {
    // Observability is best-effort and must not affect domain mutation results.
  }
};

const runMutation = async (
  context: ApiContext,
  principal: SafePrincipal,
  spec: MutationEventSpec,
  operation: () => Promise<FeatureItem>
): Promise<FeatureItem> => {
  try {
    const item = await operation();
    await emitMutationEvent(context, principal, spec, "success", item.id);
    return item;
  } catch (error) {
    await emitMutationEvent(
      context,
      principal,
      spec,
      "failure",
      spec.entityId,
      error
    );
    throw error;
  }
};

const list = api.featureItems.list
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      return toContractItems(
        await createFeatureItemService(context.repositories.featureItems).list(
          context.principal,
          input
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

const get = api.featureItems.get
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      return toContractItem(
        await createFeatureItemService(context.repositories.featureItems).get(
          context.principal,
          input
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

const create = api.featureItems.create
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const service = createFeatureItemService(
        context.repositories.featureItems
      );
      return toContractItem(
        await runMutation(
          context,
          context.principal,
          {
            name: "feature-item.created",
            procedure: "featureItems.create",
            route: "/api/orpc/featureItems/create",
            action: "create",
          },
          () => service.create(context.principal, input, context.requestId)
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

const update = api.featureItems.update
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const service = createFeatureItemService(
        context.repositories.featureItems
      );
      return toContractItem(
        await runMutation(
          context,
          context.principal,
          {
            name: "feature-item.updated",
            procedure: "featureItems.update",
            route: "/api/orpc/featureItems/update",
            action: "update",
            entityId: input.id,
          },
          () => service.update(context.principal, input, context.requestId)
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

const changeStatus = api.featureItems.changeStatus
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const service = createFeatureItemService(
        context.repositories.featureItems
      );
      return toContractItem(
        await runMutation(
          context,
          context.principal,
          {
            name: "feature-item.updated",
            procedure: "featureItems.changeStatus",
            route: "/api/orpc/featureItems/changeStatus",
            action: "change-status",
            entityId: input.id,
          },
          () =>
            service.changeStatus(context.principal, input, context.requestId)
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

const archive = api.featureItems.archive
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const service = createFeatureItemService(
        context.repositories.featureItems
      );
      return toContractItem(
        await runMutation(
          context,
          context.principal,
          {
            name: "feature-item.archived",
            procedure: "featureItems.archive",
            route: "/api/orpc/featureItems/archive",
            action: "archive",
            entityId: input.id,
          },
          () => service.archive(context.principal, input, context.requestId)
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

const adminList = api.admin.featureItems.list
  .use(requireAdmin)
  .handler(async ({ context, input, errors }) => {
    try {
      return toContractItems(
        await createFeatureItemService(context.repositories.featureItems).list(
          context.principal,
          input
        )
      );
    } catch (error) {
      return mapFeatureServiceError(error, errors);
    }
  });

export const featureItemsRoutes = {
  list,
  get,
  create,
  update,
  changeStatus,
  archive,
};

export const adminFeatureItemsList = adminList;
