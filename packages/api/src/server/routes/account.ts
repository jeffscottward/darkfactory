// What: oRPC procedures for user profile and address book management.
// Used by: packages/api/src/server/router.ts.
import type { Address } from "@darkfactory/db/schema";
import { createAccountService } from "../account-service.ts";
import {
  api,
  emitAccountMutationEvent,
  mapAccountServiceError,
  requireAuthenticated,
} from "./shared.ts";

const toContractAddress = (address: Address) => ({
  id: address.id,
  type: address.type,
  line1: address.line1,
  line2: address.line2,
  city: address.city,
  region: address.region,
  postalCode: address.postalCode,
  country: address.country,
  isPrimary: address.isPrimary,
  createdAt: address.createdAt,
  updatedAt: address.updatedAt,
});

const accountProfileGet = api.account.profile.get
  .use(requireAuthenticated)
  .handler(async ({ context, errors }) => {
    try {
      return await createAccountService(context.repositories).getProfile(
        context.authSession
      );
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const accountProfileUpdate = api.account.profile.update
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const result = await createAccountService(
        context.repositories
      ).updateProfile(context.authSession, input);
      await emitAccountMutationEvent(context, context.principal, {
        name: "account.profile.updated",
        procedure: "account.profile.update",
        action: "update",
        entityType: "profile",
      });
      return result;
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const accountAddressesList = api.account.addresses.list
  .use(requireAuthenticated)
  .handler(async ({ context, errors }) => {
    try {
      const addresses = await createAccountService(
        context.repositories
      ).listAddresses(context.principal);
      return addresses.map(toContractAddress);
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const accountAddressesCreate = api.account.addresses.create
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const address = await createAccountService(
        context.repositories
      ).createAddress(context.principal, input);
      await emitAccountMutationEvent(context, context.principal, {
        name: "account.address.created",
        procedure: "account.addresses.create",
        action: "create",
        entityType: "address",
        entityId: address.id,
      });
      return toContractAddress(address);
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const accountAddressesUpdate = api.account.addresses.update
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const address = await createAccountService(
        context.repositories
      ).updateAddress(context.principal, input);
      await emitAccountMutationEvent(context, context.principal, {
        name: "account.address.updated",
        procedure: "account.addresses.update",
        action: "update",
        entityType: "address",
        entityId: address.id,
      });
      return toContractAddress(address);
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const accountAddressesRemove = api.account.addresses.remove
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const result = await createAccountService(
        context.repositories
      ).removeAddress(context.principal, input);
      await emitAccountMutationEvent(context, context.principal, {
        name: "account.address.removed",
        procedure: "account.addresses.remove",
        action: "remove",
        entityType: "address",
        entityId: input.id,
      });
      return result;
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

const accountAddressesSetPrimary = api.account.addresses.setPrimary
  .use(requireAuthenticated)
  .handler(async ({ context, input, errors }) => {
    try {
      const address = await createAccountService(
        context.repositories
      ).setPrimaryAddress(context.principal, input);
      await emitAccountMutationEvent(context, context.principal, {
        name: "account.address.primary-set",
        procedure: "account.addresses.setPrimary",
        action: "set-primary",
        entityType: "address",
        entityId: address.id,
      });
      return toContractAddress(address);
    } catch (error) {
      return mapAccountServiceError(error, errors);
    }
  });

export const accountRoutes = {
  profile: { get: accountProfileGet, update: accountProfileUpdate },
  addresses: {
    list: accountAddressesList,
    create: accountAddressesCreate,
    update: accountAddressesUpdate,
    remove: accountAddressesRemove,
    setPrimary: accountAddressesSetPrimary,
  },
};
