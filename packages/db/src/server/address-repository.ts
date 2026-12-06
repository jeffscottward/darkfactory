// What: Drizzle repository for user addresses with single-primary locking and optimistic concurrency.
// Used by: packages/db/src/server/repositories.ts, packages/db/src/server/index.ts, packages/db/src/seeds/content.ts.
import { and as andWhere, asc, desc, eq, ne, sql } from "drizzle-orm";
import { type Address, type AddressType, addresses } from "../schema/index.ts";
import {
  type DatabaseExecutor,
  type Transaction,
  withTransaction,
} from "./client.ts";
import {
  InvalidRepositoryInputError,
  OptimisticConcurrencyError,
} from "./repository-errors.ts";
import {
  mapConflict,
  nextOptimisticVersion,
  type RepositoryDependencies,
  requireNonBlank,
  resolveDependencies,
} from "./repository-shared.ts";
import { required } from "./required.ts";

const MAX_ADDRESSES_PER_USER = 20;

const buildAddressPatch = (input: UpdateAddressInput) => ({
  ...(input.type === undefined ? {} : { type: input.type }),
  ...(input.line1 === undefined ? {} : { line1: input.line1 }),
  ...(input.line2 === undefined ? {} : { line2: input.line2 }),
  ...(input.city === undefined ? {} : { city: input.city }),
  ...(input.region === undefined ? {} : { region: input.region }),
  ...(input.postalCode === undefined ? {} : { postalCode: input.postalCode }),
  ...(input.country === undefined
    ? {}
    : { country: input.country.toUpperCase() }),
  ...(input.isPrimary === undefined ? {} : { isPrimary: input.isPrimary }),
});

export type CreateAddressInput = Readonly<{
  id?: string;
  userId: string;
  type: AddressType;
  line1: string;
  line2?: string | null;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  isPrimary?: boolean;
}>;

export type UpdateAddressInput = Readonly<{
  id: string;
  userId: string;
  type?: AddressType;
  line1?: string;
  line2?: string | null;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
  isPrimary?: boolean;
}>;
export type OptimisticAddressUpdateInput = UpdateAddressInput &
  Readonly<{ expectedUpdatedAt: Date }>;
export type OptimisticAddressIdInput = Readonly<{
  id: string;
  userId: string;
  expectedUpdatedAt: Date;
}>;

export type AddressRepository = Readonly<{
  listByUserId: (userId: string) => Promise<Address[]>;
  findByIdForUser: (id: string, userId: string) => Promise<Address | null>;
  create: (input: CreateAddressInput) => Promise<Address>;
  update: (input: UpdateAddressInput) => Promise<Address | null>;
  updateOptimistic: (
    input: OptimisticAddressUpdateInput
  ) => Promise<Address | null>;
  remove: (id: string, userId: string) => Promise<boolean>;
  removeOptimistic: (input: OptimisticAddressIdInput) => Promise<boolean>;
  setPrimary: (id: string, userId: string) => Promise<Address | null>;
  setPrimaryOptimistic: (
    input: OptimisticAddressIdInput
  ) => Promise<Address | null>;
}>;

const findAddress = async (
  database: DatabaseExecutor,
  id: string,
  userId: string
): Promise<Address | null> => {
  const [address] = await database
    .select()
    .from(addresses)
    .where(andWhere(eq(addresses.id, id), eq(addresses.userId, userId)))
    .limit(1);
  return address ?? null;
};

const lockAddressOwner = async (
  transaction: Transaction,
  userId: string
): Promise<void> => {
  await transaction.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`
  );
};
const nextPrimaryMutationVersion = async (
  transaction: Transaction,
  userId: string,
  candidate: Date,
  targetVersion?: Date
): Promise<Date> => {
  const [primary] = await transaction
    .select({ updatedAt: addresses.updatedAt })
    .from(addresses)
    .where(
      andWhere(eq(addresses.userId, userId), eq(addresses.isPrimary, true))
    )
    .limit(1);
  const priorMilliseconds = Math.max(
    targetVersion?.getTime() ?? Number.NEGATIVE_INFINITY,
    primary?.updatedAt.getTime() ?? Number.NEGATIVE_INFINITY
  );
  return Number.isFinite(priorMilliseconds)
    ? nextOptimisticVersion(candidate, new Date(priorMilliseconds))
    : candidate;
};

const clearPrimaryAddress = async (
  transaction: Transaction,
  userId: string,
  updatedAt: Date,
  excludedId?: string
): Promise<void> => {
  await transaction
    .update(addresses)
    .set({ isPrimary: false, updatedAt })
    .where(
      excludedId === undefined
        ? andWhere(eq(addresses.userId, userId), eq(addresses.isPrimary, true))
        : andWhere(
            eq(addresses.userId, userId),
            eq(addresses.isPrimary, true),
            ne(addresses.id, excludedId)
          )
    );
};

export const createAddressRepository = (
  database: DatabaseExecutor,
  dependencies: RepositoryDependencies = {}
): AddressRepository => {
  const { generateId, now } = resolveDependencies(dependencies);

  return {
    listByUserId: async (userId) => {
      return await database
        .select()
        .from(addresses)
        .where(eq(addresses.userId, userId))
        .orderBy(
          desc(addresses.isPrimary),
          asc(addresses.createdAt),
          asc(addresses.id)
        )
        .limit(MAX_ADDRESSES_PER_USER);
    },

    findByIdForUser: async (id, userId) => {
      return await findAddress(database, id, userId);
    },

    create: async (input) => {
      requireNonBlank(input.userId, "userId");
      requireNonBlank(input.line1, "line1");
      if (input.country.length !== 2) {
        throw new InvalidRepositoryInputError(
          "country must be a two-letter code"
        );
      }

      try {
        return await withTransaction(database, async (transaction) => {
          await lockAddressOwner(transaction, input.userId);
          const [addressCount] = await transaction
            .select({ value: sql<number>`count(*)::int` })
            .from(addresses)
            .where(eq(addresses.userId, input.userId));
          if ((addressCount?.value ?? 0) >= MAX_ADDRESSES_PER_USER) {
            throw new InvalidRepositoryInputError("address limit reached");
          }
          const timestamp = input.isPrimary
            ? await nextPrimaryMutationVersion(transaction, input.userId, now())
            : now();
          if (input.isPrimary) {
            await clearPrimaryAddress(transaction, input.userId, timestamp);
          }

          const [address] = await transaction
            .insert(addresses)
            .values({
              id: input.id ?? generateId(),
              userId: input.userId,
              type: input.type,
              line1: input.line1,
              line2: input.line2 ?? null,
              city: input.city,
              region: input.region,
              postalCode: input.postalCode,
              country: input.country.toUpperCase(),
              isPrimary: input.isPrimary ?? false,
              createdAt: timestamp,
              updatedAt: timestamp,
            })
            .returning();
          return required(address, "address row");
        });
      } catch (error) {
        return mapConflict(error, "address");
      }
    },

    update: async (input) => {
      requireNonBlank(input.id, "id");
      requireNonBlank(input.userId, "userId");
      if (input.line1 !== undefined) requireNonBlank(input.line1, "line1");
      if (input.country !== undefined && input.country.length !== 2) {
        throw new InvalidRepositoryInputError(
          "country must be a two-letter code"
        );
      }

      try {
        return await withTransaction(database, async (transaction) => {
          await lockAddressOwner(transaction, input.userId);
          const existing = await findAddress(
            transaction,
            input.id,
            input.userId
          );
          if (!existing) return null;

          const updatedAt =
            input.isPrimary === true
              ? await nextPrimaryMutationVersion(
                  transaction,
                  input.userId,
                  now(),
                  existing.updatedAt
                )
              : now();
          if (input.isPrimary === true) {
            await clearPrimaryAddress(
              transaction,
              input.userId,
              updatedAt,
              input.id
            );
          }

          const [address] = await transaction
            .update(addresses)
            .set({
              ...buildAddressPatch(input),
              updatedAt,
            })
            .where(
              andWhere(
                eq(addresses.id, input.id),
                eq(addresses.userId, input.userId)
              )
            )
            .returning();
          return address ?? null;
        });
      } catch (error) {
        return mapConflict(error, "address");
      }
    },

    updateOptimistic: async (input) => {
      requireNonBlank(input.id, "id");
      requireNonBlank(input.userId, "userId");
      if (input.line1 !== undefined) requireNonBlank(input.line1, "line1");
      if (input.country !== undefined && input.country.length !== 2) {
        throw new InvalidRepositoryInputError(
          "country must be a two-letter code"
        );
      }

      const values = buildAddressPatch(input);

      try {
        if (input.isPrimary === true) {
          return await withTransaction(database, async (transaction) => {
            await lockAddressOwner(transaction, input.userId);
            const existing = await findAddress(
              transaction,
              input.id,
              input.userId
            );
            if (existing === null) return null;
            if (
              existing.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
            ) {
              throw new OptimisticConcurrencyError("address");
            }

            const updatedAt = await nextPrimaryMutationVersion(
              transaction,
              input.userId,
              now(),
              existing.updatedAt
            );
            await clearPrimaryAddress(
              transaction,
              input.userId,
              updatedAt,
              input.id
            );
            const [address] = await transaction
              .update(addresses)
              .set({ ...values, updatedAt })
              .where(
                andWhere(
                  eq(addresses.id, input.id),
                  eq(addresses.userId, input.userId),
                  sql`date_trunc('milliseconds', ${addresses.updatedAt}) = ${input.expectedUpdatedAt}`
                )
              )
              .returning();
            if (address === undefined) {
              throw new OptimisticConcurrencyError("address");
            }
            return address;
          });
        }

        const [address] = await database
          .update(addresses)
          .set({
            ...values,
            updatedAt: nextOptimisticVersion(now(), input.expectedUpdatedAt),
          })
          .where(
            andWhere(
              eq(addresses.id, input.id),
              eq(addresses.userId, input.userId),
              sql`date_trunc('milliseconds', ${addresses.updatedAt}) = ${input.expectedUpdatedAt}`
            )
          )
          .returning();
        if (address !== undefined) return address;
        if ((await findAddress(database, input.id, input.userId)) === null) {
          return null;
        }
        throw new OptimisticConcurrencyError("address");
      } catch (error) {
        return mapConflict(error, "address");
      }
    },

    remove: async (id, userId) => {
      const removed = await database
        .delete(addresses)
        .where(andWhere(eq(addresses.id, id), eq(addresses.userId, userId)))
        .returning({ id: addresses.id });
      return removed.length > 0;
    },

    removeOptimistic: async (input) => {
      const removed = await database
        .delete(addresses)
        .where(
          andWhere(
            eq(addresses.id, input.id),
            eq(addresses.userId, input.userId),
            sql`date_trunc('milliseconds', ${addresses.updatedAt}) = ${input.expectedUpdatedAt}`
          )
        )
        .returning({ id: addresses.id });
      if (removed.length > 0) return true;
      if ((await findAddress(database, input.id, input.userId)) === null)
        return false;
      throw new OptimisticConcurrencyError("address");
    },

    setPrimary: async (id, userId) => {
      try {
        return await withTransaction(database, async (transaction) => {
          await lockAddressOwner(transaction, userId);
          const existing = await findAddress(transaction, id, userId);
          if (!existing) return null;
          const updatedAt = await nextPrimaryMutationVersion(
            transaction,
            userId,
            now(),
            existing.updatedAt
          );
          await clearPrimaryAddress(transaction, userId, updatedAt, id);
          const [address] = await transaction
            .update(addresses)
            .set({ isPrimary: true, updatedAt })
            .where(andWhere(eq(addresses.id, id), eq(addresses.userId, userId)))
            .returning();
          return address ?? null;
        });
      } catch (error) {
        return mapConflict(error, "address");
      }
    },

    setPrimaryOptimistic: async (input) => {
      return await withTransaction(database, async (transaction) => {
        await lockAddressOwner(transaction, input.userId);
        const existing = await findAddress(transaction, input.id, input.userId);
        if (existing === null) return null;
        if (
          existing.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new OptimisticConcurrencyError("address");
        }
        const updatedAt = await nextPrimaryMutationVersion(
          transaction,
          input.userId,
          now(),
          existing.updatedAt
        );
        await clearPrimaryAddress(
          transaction,
          input.userId,
          updatedAt,
          input.id
        );
        const [address] = await transaction
          .update(addresses)
          .set({ isPrimary: true, updatedAt })
          .where(
            andWhere(
              eq(addresses.id, input.id),
              eq(addresses.userId, input.userId),
              sql`date_trunc('milliseconds', ${addresses.updatedAt}) = ${input.expectedUpdatedAt}`
            )
          )
          .returning();
        if (address === undefined) {
          throw new OptimisticConcurrencyError("address");
        }
        return address;
      });
    },
  };
};
