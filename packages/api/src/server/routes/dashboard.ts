// What: oRPC procedure for authenticated dashboard summary aggregation.
// Used by: packages/api/src/server/router.ts.
import { toContractItems } from "./feature-items.ts";
import {
  createDashboardService,
  DashboardServiceError,
  type DashboardServiceErrorCode,
} from "../dashboard-service.ts";
import {
  api,
  requireAuthenticated,
  type ServiceErrorFactories,
} from "./shared.ts";

const mapDashboardServiceError = (
  error: unknown,
  errors: ServiceErrorFactories<DashboardServiceErrorCode>
): never => {
  if (!(error instanceof DashboardServiceError)) throw error;
  throw errors[error.code]({ message: error.message });
};

const dashboardSummary = api.dashboard.summary
  .use(requireAuthenticated)
  .handler(async ({ context, errors }) => {
    try {
      const summary = await createDashboardService(
        context.repositories.dashboard,
        context.capabilities
      ).summary(context.principal);
      return {
        ...summary,
        session: {
          userId: context.authSession.principal.userId,
          name: context.authSession.user.name,
          role: context.authSession.principal.role,
          status: "active",
          expiresAt: context.authSession.session.expiresAt,
        },
        featureItems: {
          ...summary.featureItems,
          recent: toContractItems(summary.featureItems.recent),
        },
      };
    } catch (error) {
      return mapDashboardServiceError(error, errors);
    }
  });

export const dashboardRoutes = {
  summary: dashboardSummary,
};
