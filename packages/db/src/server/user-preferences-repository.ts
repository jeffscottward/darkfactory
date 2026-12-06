// What: Drizzle repository for user preferences and theme appearance settings.
// Used by: packages/db/src/server/repositories.ts, packages/db/src/server/index.ts, packages/db/src/seeds/preferences.ts.
import { and as andWhere, eq, sql } from "drizzle-orm";
import {
  APPEARANCE_THEMES,
  type AppearanceTheme,
  DENSITIES,
  type Density,
  FONT_SIZES,
  type FontSize,
  type ProfileVisibility,
  RADII,
  type Radius,
  type UserPreferences,
  userPreferences,
} from "../schema/index.ts";
import type { DatabaseExecutor } from "./client.ts";
import {
  DatabasePersistenceError,
  InvalidRepositoryInputError,
  OptimisticConcurrencyError,
} from "./repository-errors.ts";
import {
  nextOptimisticVersion,
  type RepositoryDependencies,
  requireNonBlank,
  resolveDependencies,
} from "./repository-shared.ts";
import { required } from "./required.ts";

export type UpsertUserPreferencesInput = Readonly<{
  userId: string;
  theme: AppearanceTheme;
  fontSize: FontSize;
  density: Density;
  radius: Radius;
  emailNotifications: boolean;
  productUpdates: boolean;
  analyticsConsent: boolean;
  personalizationConsent: boolean;
  profileVisibility: ProfileVisibility;
}>;
export type OptimisticUserPreferencesInput = Readonly<{
  userId: string;
  emailNotifications: boolean;
  productUpdates: boolean;
  analyticsConsent: boolean;
  personalizationConsent: boolean;
  profileVisibility: ProfileVisibility;
  expectedUpdatedAt: Date | null;
}>;

export type UpsertUserThemeInput = Readonly<{
  userId: string;
  theme: AppearanceTheme;
  fontSize: FontSize;
  density: Density;
  radius: Radius;
  expectedUpdatedAt: Date | null;
}>;

export type UserThemePreference = Readonly<
  Pick<
    UserPreferences,
    "theme" | "fontSize" | "density" | "radius" | "updatedAt"
  >
>;

export type UserPreferencesRepository = Readonly<{
  findByUserId: (userId: string) => Promise<UserPreferences | null>;
  findThemeByUserId: (userId: string) => Promise<UserThemePreference | null>;
  upsertTheme: (input: UpsertUserThemeInput) => Promise<UserThemePreference>;
  upsert: (input: UpsertUserPreferencesInput) => Promise<UserPreferences>;
  updateOptimistic: (
    input: OptimisticUserPreferencesInput
  ) => Promise<UserPreferences>;
}>;

const requireCanonical = (
  values: readonly string[],
  value: string,
  field: string
): void => {
  if (!values.includes(value)) {
    throw new InvalidRepositoryInputError(`${field} must be canonical`);
  }
};

export const createUserPreferencesRepository = (
  database: DatabaseExecutor,
  dependencies: RepositoryDependencies = {}
): UserPreferencesRepository => {
  const { now } = resolveDependencies(dependencies);

  return {
    findThemeByUserId: async (userId) => {
      requireNonBlank(userId, "userId");
      try {
        const [preference] = await database
          .select({
            theme: userPreferences.theme,
            fontSize: userPreferences.fontSize,
            density: userPreferences.density,
            radius: userPreferences.radius,
            updatedAt: userPreferences.updatedAt,
          })
          .from(userPreferences)
          .where(eq(userPreferences.userId, userId))
          .limit(1);
        return preference ?? null;
      } catch {
        throw new DatabasePersistenceError("theme preference query");
      }
    },

    findByUserId: async (userId) => {
      const [preferences] = await database
        .select()
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);
      return preferences ?? null;
    },

    upsertTheme: async (input) => {
      requireNonBlank(input.userId, "userId");
      requireCanonical(APPEARANCE_THEMES, input.theme, "theme");
      requireCanonical(FONT_SIZES, input.fontSize, "fontSize");
      requireCanonical(DENSITIES, input.density, "density");
      requireCanonical(RADII, input.radius, "radius");

      try {
        const updatedAt =
          input.expectedUpdatedAt === null
            ? now()
            : nextOptimisticVersion(now(), input.expectedUpdatedAt);
        const [preference] =
          input.expectedUpdatedAt === null
            ? await database
                .insert(userPreferences)
                .values({
                  userId: input.userId,
                  theme: input.theme,
                  fontSize: input.fontSize,
                  density: input.density,
                  radius: input.radius,
                  updatedAt,
                })
                .onConflictDoNothing()
                .returning({
                  theme: userPreferences.theme,
                  fontSize: userPreferences.fontSize,
                  density: userPreferences.density,
                  radius: userPreferences.radius,
                  updatedAt: userPreferences.updatedAt,
                })
            : await database
                .update(userPreferences)
                .set({
                  theme: input.theme,
                  fontSize: input.fontSize,
                  density: input.density,
                  radius: input.radius,
                  updatedAt,
                })
                .where(
                  andWhere(
                    eq(userPreferences.userId, input.userId),
                    sql`date_trunc('milliseconds', ${userPreferences.updatedAt}) = ${input.expectedUpdatedAt}`
                  )
                )
                .returning({
                  theme: userPreferences.theme,
                  fontSize: userPreferences.fontSize,
                  density: userPreferences.density,
                  radius: userPreferences.radius,
                  updatedAt: userPreferences.updatedAt,
                });
        if (preference === undefined) {
          throw new OptimisticConcurrencyError("theme preference");
        }
        return preference;
      } catch (error) {
        if (
          error instanceof InvalidRepositoryInputError ||
          error instanceof OptimisticConcurrencyError
        ) {
          throw error;
        }
        throw new DatabasePersistenceError("theme preference upsert");
      }
    },

    upsert: async (input) => {
      requireNonBlank(input.userId, "userId");
      const [preferences] = await database
        .insert(userPreferences)
        .values(input)
        .onConflictDoUpdate({
          target: userPreferences.userId,
          set: {
            theme: input.theme,
            fontSize: input.fontSize,
            density: input.density,
            radius: input.radius,
            emailNotifications: input.emailNotifications,
            productUpdates: input.productUpdates,
            analyticsConsent: input.analyticsConsent,
            personalizationConsent: input.personalizationConsent,
            profileVisibility: input.profileVisibility,
            updatedAt: now(),
          },
        })
        .returning();
      return required(preferences, "preferences row");
    },

    updateOptimistic: async (input) => {
      requireNonBlank(input.userId, "userId");
      const updatedAt =
        input.expectedUpdatedAt === null
          ? now()
          : nextOptimisticVersion(now(), input.expectedUpdatedAt);
      const values = {
        emailNotifications: input.emailNotifications,
        productUpdates: input.productUpdates,
        analyticsConsent: input.analyticsConsent,
        personalizationConsent: input.personalizationConsent,
        profileVisibility: input.profileVisibility,
        updatedAt,
      };
      const [preferences] =
        input.expectedUpdatedAt === null
          ? await database
              .insert(userPreferences)
              .values({ userId: input.userId, ...values })
              .onConflictDoNothing()
              .returning()
          : await database
              .update(userPreferences)
              .set(values)
              .where(
                andWhere(
                  eq(userPreferences.userId, input.userId),
                  sql`date_trunc('milliseconds', ${userPreferences.updatedAt}) = ${input.expectedUpdatedAt}`
                )
              )
              .returning();
      if (preferences === undefined) {
        throw new OptimisticConcurrencyError("user preferences");
      }
      return preferences;
    },
  };
};
