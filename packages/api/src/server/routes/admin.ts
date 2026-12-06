// What: oRPC procedures for admin user directory listing and admin feature items.
// Used by: packages/api/src/server/router.ts.
import {
  AdminUsersServiceError,
  type AdminUsersServiceErrorCode,
  createAdminUsersService,
} from "../admin-users-service.ts";
import { adminFeatureItemsList } from "./feature-items.ts";
import { api, requireAdmin, type ServiceErrorFactories } from "./shared.ts";

const mapAdminUsersServiceError = (
  error: unknown,
  errors: ServiceErrorFactories<AdminUsersServiceErrorCode>
): never => {
  if (!(error instanceof AdminUsersServiceError)) throw error;
  throw errors[error.code]({ message: error.message });
};

const adminUsersList = api.admin.users.list
  .use(requireAdmin)
  .handler(async ({ context, input, errors }) => {
    try {
      return await createAdminUsersService(
        context.repositories.adminUsers
      ).list(input);
    } catch (error) {
      return mapAdminUsersServiceError(error, errors);
    }
  });

export const adminRoutes = {
  featureItems: { list: adminFeatureItemsList },
  users: { list: adminUsersList },
};
