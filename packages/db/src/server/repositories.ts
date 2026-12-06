// What: Composes all core and generated Drizzle repositories for a database executor.
// Used by: packages/db/src/server/index.ts.
import {
  createGeneratedFeatureRepositories,
  type GeneratedFeatureRepositories,
} from "../generated/repository-registry.ts";
import {
  type AddressRepository,
  createAddressRepository,
} from "./address-repository.ts";
import {
  type AdminUsersRepository,
  createAdminUsersRepository,
} from "./admin-users-repository.ts";
import type { DatabaseExecutor } from "./client.ts";
import {
  createDashboardRepository,
  type DashboardRepository,
} from "./dashboard-repository.ts";
import {
  createFeatureItemRepository,
  type FeatureItemRepository,
} from "./feature-item-repository.ts";
import {
  createProfileRepository,
  type ProfileRepository,
} from "./profile-repository.ts";
import type { RepositoryDependencies } from "./repository-shared.ts";
import {
  createUserPreferencesRepository,
  type UserPreferencesRepository,
} from "./user-preferences-repository.ts";

export type Repositories = Readonly<{
  profiles: ProfileRepository;
  addresses: AddressRepository;
  userPreferences: UserPreferencesRepository;
  featureItems: FeatureItemRepository;
  adminUsers: AdminUsersRepository;
  dashboard: DashboardRepository;
  generated?: GeneratedFeatureRepositories;
}>;

export const createRepositories = (
  database: DatabaseExecutor,
  dependencies: RepositoryDependencies = {}
): Repositories => ({
  profiles: createProfileRepository(database, dependencies),
  addresses: createAddressRepository(database, dependencies),
  userPreferences: createUserPreferencesRepository(database, dependencies),
  featureItems: createFeatureItemRepository(database, dependencies),
  adminUsers: createAdminUsersRepository(database),
  dashboard: createDashboardRepository(database),
  generated: createGeneratedFeatureRepositories(database),
});
