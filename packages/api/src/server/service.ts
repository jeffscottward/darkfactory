// What: Feature item and theme preference services with owner-scoped access and typed service errors.
// Used by: packages/api/src/server/routes/feature-items.ts (createFeatureItemService), scripts/generate-feature/live-templates.ts.
// See: docs/getting-started.md#add-your-first-feature; packages/db/src/server/index.ts.
import type { SafePrincipal } from "@darkfactory/auth/types";
import type {
  FeatureItem,
  FeatureItemMetadata,
  FeatureItemStatus,
} from "@darkfactory/db/schema";
import {
  DatabaseConflictError,
  DatabasePersistenceError,
  type FeatureItemRepository,
  InvalidRepositoryInputError,
  type UserPreferencesRepository,
  type UserThemePreference,
} from "@darkfactory/db/server";
import type {
  ThemePreferenceOutput,
  UpdateThemePreferenceInput,
} from "../contract.ts";

export type FeatureServiceErrorCode =
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "VALIDATION_ERROR"
  | "STORAGE_ERROR";

export class FeatureServiceError extends Error {
  readonly code: FeatureServiceErrorCode;

  constructor(code: FeatureServiceErrorCode, message: string) {
    super(message);
    this.name = "FeatureServiceError";
    this.code = code;
  }
}

export type OwnerScopeInput = Readonly<{
  ownerId?: string | undefined;
  query?: string | undefined;
  status?: FeatureItemStatus | undefined;
  limit?: number | undefined;
}>;
export type ItemScopeInput = Readonly<{
  id: string;
  ownerId?: string | undefined;
}>;
export type CreateFeatureInput = OwnerScopeInput &
  Readonly<{
    name: string;
    description: string;
    metadata?: FeatureItemMetadata | undefined;
  }>;
export type UpdateFeatureInput = ItemScopeInput &
  Readonly<{
    name?: string | undefined;
    description?: string | undefined;
    metadata?: FeatureItemMetadata | undefined;
  }>;
export type ChangeFeatureStatusInput = ItemScopeInput &
  Readonly<{ status: FeatureItemStatus }>;

export type FeatureItemService = Readonly<{
  list: (
    principal: SafePrincipal,
    input: OwnerScopeInput
  ) => Promise<FeatureItem[]>;
  get: (
    principal: SafePrincipal,
    input: ItemScopeInput
  ) => Promise<FeatureItem>;
  create: (
    principal: SafePrincipal,
    input: CreateFeatureInput,
    requestId: string
  ) => Promise<FeatureItem>;
  update: (
    principal: SafePrincipal,
    input: UpdateFeatureInput,
    requestId: string
  ) => Promise<FeatureItem>;
  changeStatus: (
    principal: SafePrincipal,
    input: ChangeFeatureStatusInput,
    requestId: string
  ) => Promise<FeatureItem>;
  archive: (
    principal: SafePrincipal,
    input: ItemScopeInput,
    requestId: string
  ) => Promise<FeatureItem>;
}>;

const ownerFor = (
  principal: SafePrincipal,
  requestedOwnerId?: string
): string => {
  if (
    requestedOwnerId !== undefined &&
    requestedOwnerId !== principal.userId &&
    principal.role !== "admin"
  ) {
    throw new FeatureServiceError(
      "FORBIDDEN",
      "Members may access only their own feature items"
    );
  }

  return requestedOwnerId ?? principal.userId;
};

const mapRepositoryError = (error: unknown): never => {
  if (error instanceof FeatureServiceError) throw error;
  if (error instanceof InvalidRepositoryInputError) {
    throw new FeatureServiceError("VALIDATION_ERROR", error.message);
  }
  if (error instanceof DatabaseConflictError) {
    throw new FeatureServiceError("CONFLICT", error.message);
  }
  if (error instanceof DatabasePersistenceError) {
    throw new FeatureServiceError(
      "STORAGE_ERROR",
      "Feature item storage is unavailable"
    );
  }
  throw error;
};

const runRepository = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    return mapRepositoryError(error);
  }
};

const requireItem = (item: FeatureItem | null): FeatureItem => {
  if (item === null) {
    throw new FeatureServiceError("NOT_FOUND", "Feature item not found");
  }
  return item;
};

const ALLOWED_STATUS_TRANSITIONS: Readonly<
  Record<FeatureItemStatus, readonly FeatureItemStatus[]>
> = {
  draft: ["active", "archived"],
  active: ["draft", "archived"],
  archived: [],
};

export const createFeatureItemService = (
  repository: FeatureItemRepository
): FeatureItemService => ({
  list: async (principal, input) => {
    const ownerId = ownerFor(principal, input.ownerId);
    if (
      input.query === undefined &&
      input.status === undefined &&
      input.limit === undefined
    )
      return runRepository(() => repository.listByOwner(ownerId));
    return await runRepository(() =>
      repository.listByOwner(ownerId, {
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
    );
  },

  get: async (principal, input) => {
    const ownerId = ownerFor(principal, input.ownerId);
    const found = await runRepository(() => {
      return repository.findByIdForOwner(input.id, ownerId);
    });
    return requireItem(found);
  },

  create: async (principal, input, requestId) => {
    const ownerId = ownerFor(principal, input.ownerId);
    return await runRepository(() => {
      return repository.create(
        {
          ownerId,
          name: input.name,
          description: input.description,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        },
        { actorUserId: principal.userId, requestId }
      );
    });
  },

  update: async (principal, input, requestId) => {
    const ownerId = ownerFor(principal, input.ownerId);
    const updated = await runRepository(() => {
      return repository.update(
        {
          id: input.id,
          ownerId,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.description === undefined
            ? {}
            : { description: input.description }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        },
        { actorUserId: principal.userId, requestId }
      );
    });
    return requireItem(updated);
  },

  changeStatus: async (principal, input, requestId) => {
    const ownerId = ownerFor(principal, input.ownerId);
    const current = requireItem(
      await runRepository(() => {
        return repository.findByIdForOwner(input.id, ownerId);
      })
    );
    if (!ALLOWED_STATUS_TRANSITIONS[current.status].includes(input.status)) {
      throw new FeatureServiceError(
        "CONFLICT",
        `Cannot change feature item status from ${current.status} to ${input.status}`
      );
    }

    const updated = await runRepository(() => {
      return repository.update(
        { id: input.id, ownerId, status: input.status },
        { actorUserId: principal.userId, requestId }
      );
    });
    return requireItem(updated);
  },

  archive: async (principal, input, requestId) => {
    const ownerId = ownerFor(principal, input.ownerId);
    const current = requireItem(
      await runRepository(() => {
        return repository.findByIdForOwner(input.id, ownerId);
      })
    );
    if (current.status === "archived") {
      throw new FeatureServiceError(
        "CONFLICT",
        "Feature item is already archived"
      );
    }

    const archived = await runRepository(() => {
      return repository.archive(input.id, ownerId, {
        actorUserId: principal.userId,
        requestId,
      });
    });
    return requireItem(archived);
  },
});

export type ThemePreferenceServiceErrorCode =
  | "CONFLICT"
  | "VALIDATION_ERROR"
  | "STORAGE_ERROR";

export class ThemePreferenceServiceError extends Error {
  readonly code: ThemePreferenceServiceErrorCode;

  constructor(code: ThemePreferenceServiceErrorCode, message: string) {
    super(message);
    this.name = "ThemePreferenceServiceError";
    this.code = code;
  }
}

export type ThemePreferenceService = Readonly<{
  get: (principal: SafePrincipal) => Promise<ThemePreferenceOutput>;
  update: (
    principal: SafePrincipal,
    input: UpdateThemePreferenceInput
  ) => Promise<ThemePreferenceOutput>;
}>;

const DEFAULT_THEME_PREFERENCE: ThemePreferenceOutput = {
  theme: "system",
  fontSize: "default",
  density: "default",
  radius: "small",
  updatedAt: null,
};

const toThemePreferenceOutput = (
  preference: UserThemePreference
): ThemePreferenceOutput => ({
  theme: preference.theme,
  fontSize: preference.fontSize,
  density: preference.density,
  radius: preference.radius,
  updatedAt: preference.updatedAt,
});

const mapThemeRepositoryError = (error: unknown): never => {
  if (error instanceof ThemePreferenceServiceError) throw error;
  if (error instanceof InvalidRepositoryInputError) {
    throw new ThemePreferenceServiceError(
      "VALIDATION_ERROR",
      "Theme preference validation failed"
    );
  }
  if (error instanceof DatabaseConflictError) {
    throw new ThemePreferenceServiceError(
      "CONFLICT",
      "Theme preference conflict"
    );
  }
  if (error instanceof DatabasePersistenceError) {
    throw new ThemePreferenceServiceError(
      "STORAGE_ERROR",
      "Theme preference storage is unavailable"
    );
  }
  throw error;
};

const runThemeRepository = async <T>(
  operation: () => Promise<T>
): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    return mapThemeRepositoryError(error);
  }
};

export const createThemePreferenceService = (
  repository: UserPreferencesRepository
): ThemePreferenceService => ({
  get: async (principal) => {
    const operation = (): Promise<UserThemePreference | null> => {
      return repository.findThemeByUserId(principal.userId);
    };
    const preference = await runThemeRepository(operation);
    return preference === null
      ? DEFAULT_THEME_PREFERENCE
      : toThemePreferenceOutput(preference);
  },

  update: async (principal, input) => {
    const operation = (): Promise<UserThemePreference> => {
      return repository.upsertTheme({
        userId: principal.userId,
        theme: input.theme,
        fontSize: input.fontSize,
        density: input.density,
        radius: input.radius,
        expectedUpdatedAt: input.expectedUpdatedAt,
      });
    };
    return toThemePreferenceOutput(await runThemeRepository(operation));
  },
});
