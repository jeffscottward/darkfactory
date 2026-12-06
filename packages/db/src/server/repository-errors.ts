// What: Typed persistence and input errors shared across Drizzle repositories.
// Used by: packages/db/src/server/*-repository.ts and packages/db/src/server/index.ts.
export class DatabaseConflictError extends Error {
  constructor(entity: string) {
    super(`${entity} conflicts with an existing record`);
    this.name = "DatabaseConflictError";
  }
}

export class OptimisticConcurrencyError extends DatabaseConflictError {
  constructor(entity: string) {
    super(entity);
    this.name = "OptimisticConcurrencyError";
  }
}

export class DatabasePersistenceError extends Error {
  constructor(operation: string) {
    super(`Database operation failed: ${operation}`);
    this.name = "DatabasePersistenceError";
  }
}

export class InvalidRepositoryInputError extends Error {
  constructor(message: string) {
    super(`Invalid repository input: ${message}`);
    this.name = "InvalidRepositoryInputError";
  }
}
