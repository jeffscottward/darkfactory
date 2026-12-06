// What: Drizzle repository for user profiles with optimistic concurrency support.
// Used by: packages/db/src/server/repositories.ts, packages/db/src/server/index.ts, packages/db/src/seeds/profiles.ts.
import { and as andWhere, eq, sql } from "drizzle-orm";
import { type Profile, profiles } from "../schema/index.ts";
import type { DatabaseExecutor } from "./client.ts";
import { OptimisticConcurrencyError } from "./repository-errors.ts";
import {
  nextOptimisticVersion,
  type RepositoryDependencies,
  requireNonBlank,
  resolveDependencies,
} from "./repository-shared.ts";
import { required } from "./required.ts";

export type UpsertProfileInput = Readonly<{
  userId: string;
  firstName: string | null;
  lastName: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  phone: string | null;
  businessName: string | null;
  jobTitle: string | null;
  biography: string | null;
  timezone: string;
  locale: string;
  dateOfBirth: string | null;
}>;
export type OptimisticProfileInput = UpsertProfileInput &
  Readonly<{ expectedUpdatedAt: Date | null }>;

export type ProfileRepository = Readonly<{
  findByUserId: (userId: string) => Promise<Profile | null>;
  upsert: (input: UpsertProfileInput) => Promise<Profile>;
  updateOptimistic: (input: OptimisticProfileInput) => Promise<Profile>;
}>;

export const createProfileRepository = (
  database: DatabaseExecutor,
  dependencies: RepositoryDependencies = {}
): ProfileRepository => {
  const { now } = resolveDependencies(dependencies);

  return {
    findByUserId: async (userId) => {
      const [profile] = await database
        .select()
        .from(profiles)
        .where(eq(profiles.userId, userId))
        .limit(1);
      return profile ?? null;
    },

    upsert: async (input) => {
      requireNonBlank(input.userId, "userId");
      requireNonBlank(input.timezone, "timezone");
      requireNonBlank(input.locale, "locale");
      const updatedAt = now();
      const [profile] = await database
        .insert(profiles)
        .values(input)
        .onConflictDoUpdate({
          target: profiles.userId,
          set: {
            firstName: input.firstName,
            lastName: input.lastName,
            displayName: input.displayName,
            avatarUrl: input.avatarUrl,
            phone: input.phone,
            businessName: input.businessName,
            jobTitle: input.jobTitle,
            biography: input.biography,
            timezone: input.timezone,
            locale: input.locale,
            dateOfBirth: input.dateOfBirth,
            updatedAt,
          },
        })
        .returning();
      return required(profile, "profile row");
    },

    updateOptimistic: async (input) => {
      requireNonBlank(input.userId, "userId");
      requireNonBlank(input.timezone, "timezone");
      requireNonBlank(input.locale, "locale");
      const updatedAt =
        input.expectedUpdatedAt === null
          ? now()
          : nextOptimisticVersion(now(), input.expectedUpdatedAt);
      const values = {
        userId: input.userId,
        firstName: input.firstName,
        lastName: input.lastName,
        displayName: input.displayName,
        avatarUrl: input.avatarUrl,
        phone: input.phone,
        businessName: input.businessName,
        jobTitle: input.jobTitle,
        biography: input.biography,
        timezone: input.timezone,
        locale: input.locale,
        dateOfBirth: input.dateOfBirth,
        updatedAt,
      };
      const [profile] =
        input.expectedUpdatedAt === null
          ? await database
              .insert(profiles)
              .values(values)
              .onConflictDoNothing()
              .returning()
          : await database
              .update(profiles)
              .set(values)
              .where(
                andWhere(
                  eq(profiles.userId, input.userId),
                  sql`date_trunc('milliseconds', ${profiles.updatedAt}) = ${input.expectedUpdatedAt}`
                )
              )
              .returning();
      if (profile === undefined) {
        throw new OptimisticConcurrencyError("profile");
      }
      return profile;
    },
  };
};
