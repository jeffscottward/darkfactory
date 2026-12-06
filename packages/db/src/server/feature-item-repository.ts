// What: Drizzle repository for feature items with transactional audit and outbox writes.
// Used by: packages/db/src/server/repositories.ts, packages/db/src/server/index.ts, packages/db/src/seeds/content.ts.
import {
  and as andWhere,
  desc,
  eq,
  ilike,
  or as orWhere,
  type SQL,
} from "drizzle-orm";
import {
  auditRecords,
  type FeatureItem,
  type FeatureItemMetadata,
  type FeatureItemStatus,
  featureItems,
  outboxEvents,
} from "../schema/index.ts";
import {
  type DatabaseExecutor,
  type Transaction,
  withTransaction,
} from "./client.ts";
import { InvalidRepositoryInputError } from "./repository-errors.ts";
import {
  mapFeatureMutationError,
  type RepositoryDependencies,
  type ResolvedRepositoryDependencies,
  requireNonBlank,
  resolveDependencies,
  validateFeatureMetadata,
} from "./repository-shared.ts";
import { required } from "./required.ts";

export type FeatureMutationContext = Readonly<{
  actorUserId: string | null;
  requestId: string;
}>;

export type CreateFeatureItemInput = Readonly<{
  id?: string;
  ownerId: string;
  name: string;
  description: string;
  status?: FeatureItemStatus;
  metadata?: FeatureItemMetadata;
}>;

export type UpdateFeatureItemInput = Readonly<{
  id: string;
  ownerId: string;
  name?: string;
  description?: string;
  status?: FeatureItemStatus;
  metadata?: FeatureItemMetadata;
}>;

export type FeatureListFilters = Readonly<{
  query?: string;
  status?: FeatureItemStatus;
  limit?: number;
}>;

export type FeatureItemRepository = Readonly<{
  listByOwner: (
    ownerId: string,
    filters?: FeatureListFilters
  ) => Promise<FeatureItem[]>;
  findByIdForOwner: (
    id: string,
    ownerId: string
  ) => Promise<FeatureItem | null>;
  create: (
    input: CreateFeatureItemInput,
    context: FeatureMutationContext
  ) => Promise<FeatureItem>;
  update: (
    input: UpdateFeatureItemInput,
    context: FeatureMutationContext
  ) => Promise<FeatureItem | null>;
  archive: (
    id: string,
    ownerId: string,
    context: FeatureMutationContext
  ) => Promise<FeatureItem | null>;
}>;

type FeatureMutationAction =
  | "feature_item.created"
  | "feature_item.updated"
  | "feature_item.archived";

const validateMutationContext = (context: FeatureMutationContext): void => {
  requireNonBlank(context.requestId, "requestId");
  if (context.actorUserId !== null) {
    requireNonBlank(context.actorUserId, "actorUserId");
  }
};

const writeMutationRecords = async (
  transaction: Transaction,
  item: FeatureItem,
  action: FeatureMutationAction,
  context: FeatureMutationContext,
  metadata: FeatureItemMetadata,
  dependencies: ResolvedRepositoryDependencies,
  occurredAt: Date
): Promise<void> => {
  await transaction.insert(auditRecords).values({
    id: dependencies.generateId(),
    actorUserId: context.actorUserId,
    action,
    entityType: "feature_item",
    entityId: item.id,
    metadata,
    requestId: context.requestId,
    createdAt: occurredAt,
  });

  await transaction.insert(outboxEvents).values({
    id: dependencies.generateId(),
    eventType: action,
    aggregateType: "feature_item",
    aggregateId: item.id,
    payload: {
      id: item.id,
      ownerId: item.ownerId,
      status: item.status,
    },
    occurredAt,
    attemptCount: 0,
  });
};

const findFeatureItem = async (
  database: DatabaseExecutor,
  id: string,
  ownerId: string
): Promise<FeatureItem | null> => {
  const [item] = await database
    .select()
    .from(featureItems)
    .where(andWhere(eq(featureItems.id, id), eq(featureItems.ownerId, ownerId)))
    .limit(1);
  return item ?? null;
};

export const createFeatureItemRepository = (
  database: DatabaseExecutor,
  repositoryDependencies: RepositoryDependencies = {}
): FeatureItemRepository => {
  const dependencies = resolveDependencies(repositoryDependencies);

  return {
    listByOwner: async (ownerId, filters = {}) => {
      const limit = filters.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new InvalidRepositoryInputError(
          "feature list limit must be 1-100"
        );
      }
      if (filters.query !== undefined) {
        requireNonBlank(filters.query, "query");
        if (filters.query.length > 200) {
          throw new InvalidRepositoryInputError(
            "query must not exceed 200 characters"
          );
        }
      }
      const conditions: (SQL | undefined)[] = [
        eq(featureItems.ownerId, ownerId),
      ];
      if (filters.query !== undefined) {
        const escaped = filters.query
          .replaceAll("\\", "\\\\")
          .replaceAll("%", "\\%")
          .replaceAll("_", "\\_");
        const pattern = `%${escaped}%`;
        conditions.push(
          orWhere(
            ilike(featureItems.name, pattern),
            ilike(featureItems.description, pattern)
          )
        );
      }
      if (filters.status !== undefined) {
        conditions.push(eq(featureItems.status, filters.status));
      }
      return await database
        .select()
        .from(featureItems)
        .where(andWhere(...conditions))
        .orderBy(desc(featureItems.updatedAt), desc(featureItems.id))
        .limit(limit);
    },

    findByIdForOwner: async (id, ownerId) => {
      return await findFeatureItem(database, id, ownerId);
    },

    create: async (input, context) => {
      requireNonBlank(input.ownerId, "ownerId");
      requireNonBlank(input.name, "name");
      validateMutationContext(context);
      const metadata = validateFeatureMetadata(
        input.metadata === undefined ? {} : input.metadata
      );

      try {
        return await withTransaction(database, async (transaction) => {
          const timestamp = dependencies.now();
          const [item] = await transaction
            .insert(featureItems)
            .values({
              id: input.id ?? dependencies.generateId(),
              ownerId: input.ownerId,
              name: input.name,
              description: input.description,
              status: input.status ?? "draft",
              metadata,
              createdAt: timestamp,
              updatedAt: timestamp,
            })
            .returning();
          const createdItem = required(item, "feature item row");
          await writeMutationRecords(
            transaction,
            createdItem,
            "feature_item.created",
            context,
            { status: createdItem.status },
            dependencies,
            timestamp
          );
          return createdItem;
        });
      } catch (error) {
        return mapFeatureMutationError(error);
      }
    },

    update: async (input, context) => {
      requireNonBlank(input.id, "id");
      requireNonBlank(input.ownerId, "ownerId");
      if (input.name !== undefined) requireNonBlank(input.name, "name");
      validateMutationContext(context);
      const metadata =
        input.metadata === undefined
          ? undefined
          : validateFeatureMetadata(input.metadata);

      const changedFields = [
        input.name === undefined ? null : "name",
        input.description === undefined ? null : "description",
        input.status === undefined ? null : "status",
        input.metadata === undefined ? null : "metadata",
      ].filter((field): field is string => field !== null);
      if (changedFields.length === 0) {
        throw new InvalidRepositoryInputError(
          "feature item update must change at least one field"
        );
      }

      try {
        return await withTransaction(database, async (transaction) => {
          const timestamp = dependencies.now();
          const [item] = await transaction
            .update(featureItems)
            .set({
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.description === undefined
                ? {}
                : { description: input.description }),
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(metadata === undefined ? {} : { metadata }),
              updatedAt: timestamp,
            })
            .where(
              andWhere(
                eq(featureItems.id, input.id),
                eq(featureItems.ownerId, input.ownerId)
              )
            )
            .returning();
          if (!item) return null;

          await writeMutationRecords(
            transaction,
            item,
            "feature_item.updated",
            context,
            { changedFields },
            dependencies,
            timestamp
          );
          return item;
        });
      } catch (error) {
        return mapFeatureMutationError(error);
      }
    },

    archive: async (id, ownerId, context) => {
      requireNonBlank(id, "id");
      requireNonBlank(ownerId, "ownerId");
      validateMutationContext(context);

      try {
        return await withTransaction(database, async (transaction) => {
          const timestamp = dependencies.now();
          const [item] = await transaction
            .update(featureItems)
            .set({ status: "archived", updatedAt: timestamp })
            .where(
              andWhere(
                eq(featureItems.id, id),
                eq(featureItems.ownerId, ownerId)
              )
            )
            .returning();
          if (!item) return null;

          await writeMutationRecords(
            transaction,
            item,
            "feature_item.archived",
            context,
            { status: "archived" },
            dependencies,
            timestamp
          );
          return item;
        });
      } catch (error) {
        return mapFeatureMutationError(error);
      }
    },
  };
};
