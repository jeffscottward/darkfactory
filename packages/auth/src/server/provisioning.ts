// What: Idempotent user profile and preferences provisioning inside or outside a transaction.
// Used by: packages/auth/src/server/auth-factory.ts, packages/auth/src/server/seed-identity.ts, packages/auth/src/server.ts.
import { profiles, userPreferences } from "@darkfactory/db/schema";
import {
  type Database,
  type DatabaseExecutor,
  withTransaction,
} from "@darkfactory/db/server";

export type ProvisionableUser = Readonly<{
  id: string;
  name: string;
}>;

export const supportsTransactions = (database: Database): boolean => {
  return (
    typeof (database as unknown as { transaction?: unknown }).transaction ===
    "function"
  );
};

export const ensureUserResourcesWithExecutor = async (
  database: DatabaseExecutor,
  user: ProvisionableUser
): Promise<void> => {
  await database
    .insert(profiles)
    .values({
      userId: user.id,
      displayName: user.name,
    })
    .onConflictDoNothing({ target: profiles.userId });

  await database
    .insert(userPreferences)
    .values({ userId: user.id })
    .onConflictDoNothing({ target: userPreferences.userId });
};

export const ensureUserResources = async (
  database: Database,
  user: ProvisionableUser
): Promise<void> => {
  await withTransaction(database, async (transaction) => {
    return await ensureUserResourcesWithExecutor(transaction, user);
  });
};
