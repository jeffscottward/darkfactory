// What: oRPC implementation of appContract composing domain route modules.
// Used by: packages/api/src/server/handler.ts, packages/api/src/server/index.ts (appRouter).
// See: packages/api/src/contract.ts#appContract; docs/getting-started.md#add-your-first-feature.
import type { SafeAuthSession, SafePrincipal } from "@darkfactory/auth/server";
import { generatedFeatureRouters } from "../generated/router-registry.ts";
import type { ApiContext } from "./context.ts";
import { accountRoutes } from "./routes/account.ts";
import { adminRoutes } from "./routes/admin.ts";
import { contactRoutes } from "./routes/contact.ts";
import { dashboardRoutes } from "./routes/dashboard.ts";
import { featureItemsRoutes } from "./routes/feature-items.ts";
import { preferencesRoutes } from "./routes/preferences.ts";
import { api } from "./routes/shared.ts";

export const appRouter = api.router({
  featureItems: featureItemsRoutes,
  ...generatedFeatureRouters,
  contact: contactRoutes,
  account: accountRoutes,
  admin: adminRoutes,
  preferences: preferencesRoutes,
  dashboard: dashboardRoutes,
});

export type AuthenticatedApiContext = ApiContext &
  Readonly<{ principal: SafePrincipal; authSession: SafeAuthSession }>;
