// What: Public server entrypoint for Better Auth factory, provisioning, seed identity, session guards and route handler.
// Used by: apps/web/src/server/request-scope.ts, apps/operator/src/server/operator-auth.ts.
// See: docs/debugging.md#symptom--where-to-look (Auth cookie missing); packages/auth/src/db.ts.
export { createAtomicAuthRateLimitStorage } from "./rate-limit-storage.ts";
export {
  type AuthFactoryOptions,
  createAuth,
  type DarkFactoryAuth,
  EMAIL_VERIFICATION_DELIVERY_ERROR_CODE,
  PASSWORD_RESET_DELIVERY_ERROR_CODE,
} from "./server/auth-factory.ts";
export { createAuthHandler } from "./server/handler.ts";
export {
  ensureUserResources,
  type ProvisionableUser,
} from "./server/provisioning.ts";
export {
  type DevelopmentSeedIdentity,
  type DevelopmentSeedIdentityPreparationOptions,
  developmentSeedCrypto,
  ensureDevelopmentSeedIdentity,
  type PreparedDevelopmentSeedIdentity,
} from "./server/seed-identity.ts";
export { requireRole, requireSession } from "./server/session.ts";
export type {
  SafeAuthSession,
  SafeAuthUser,
  SafePrincipal,
  SafeSessionRecord,
  UserRole,
  UserStatus,
} from "./types.ts";
export { AUTHORIZATION_ERROR_CODES, AuthAuthorizationError } from "./types.ts";
