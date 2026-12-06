import { createHash } from "node:crypto";
import type { JsonValue } from "@darkfactory/db/schema";
import type { DatabaseExecutor } from "@darkfactory/db/server";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  GENESIS_WORKFLOW_JOURNAL_HASH,
  type WorkflowJournalEntry,
  type WorkflowRun,
  type WorkflowSnapshot,
} from "../../schema/workflow.ts";
import {
  type AddWorkflowMessageAndAppendInput,
  type AppendWorkflowInput,
  canonicalWorkflowJson,
  createWorkflowRepository,
  decodeWorkflowRunsCursor,
  encodeWorkflowRunsCursor,
  hashWorkflowJournalEntryV1,
  MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL,
  MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER,
  MAX_WORKFLOW_MESSAGES_PER_RUN,
  MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER,
  type PersistedWorkflowEvent,
  StaleWorkflowApprovalError,
  WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS,
  WorkflowConcurrencyError,
  WorkflowMessageCapacityError,
  WorkflowPersistenceInputError,
  type WorkflowProjection,
  WorkflowProjectionIntegrityError,
  WorkflowRunCapacityError,
  WorkflowRunNotFoundError,
  WorkflowRunSubmissionRateError,
  WorkflowRunTerminalError,
} from "./workflow-repository.ts";

const EVENT: PersistedWorkflowEvent = {
  type: "RUN_SUBMITTED",
  eventId: "event-1",
  eventVersion: 1,
  machineVersion: 1,
  occurredAt: "2026-07-29T12:00:00.000Z",
  taskId: "task-1",
  workspaceId: "workspace-1",
  taskRevision: "revision-1",
  taskHash: "a".repeat(64),
  scope: "packages/db",
};

const SECOND_EVENT: PersistedWorkflowEvent = {
  ...EVENT,
  type: "OPERATOR_MESSAGE_ADDED",
  eventId: "event-2",
  occurredAt: "2026-07-29T12:01:00.000Z",
  messageId: "message-1",
};

type ScriptedQueryResult = readonly unknown[] | Error;
type ScriptedDatabaseInput = Readonly<{
  selects?: ScriptedQueryResult[];
  inserts?: ScriptedQueryResult[];
  updates?: ScriptedQueryResult[];
  executes?: ScriptedQueryResult[];
}>;
interface UnknownRecord {
  readonly [key: string]: unknown;
}
interface JsonRecord {
  readonly [key: string]: JsonValue;
}
type ScriptedQueryCase = Readonly<{ rows: ScriptedQueryResult }>;
interface RecordedQuery {
  kind: "select" | "insert" | "update";
  arguments: unknown[];
  methods: Readonly<{ name: string; arguments: unknown[] }>[];
}

const scriptedDatabase = (input: ScriptedDatabaseInput = {}) => {
  const queues = {
    select: [...(input.selects ?? [])],
    insert: [...(input.inserts ?? [])],
    update: [...(input.updates ?? [])],
    execute: [...(input.executes ?? [])],
  };
  const queries: RecordedQuery[] = [];
  const executed: unknown[] = [];
  const transactionOptions: unknown[] = [];
  const lifecycle = { commits: 0, rollbacks: 0 };
  const take = (
    queue: ScriptedQueryResult[],
    fallback: readonly unknown[] = []
  ): readonly unknown[] => {
    const result = queue.shift() ?? fallback;
    if (result instanceof Error) throw result;
    return result;
  };
  const query = (
    kind: RecordedQuery["kind"],
    arguments_: unknown[],
    rows: readonly unknown[]
  ) => {
    const record: RecordedQuery = {
      kind,
      arguments: arguments_,
      methods: [],
    };
    queries.push(record);
    const builder: Record<string, unknown> = {};
    for (const name of [
      "from",
      "where",
      "limit",
      "orderBy",
      "innerJoin",
      "values",
      "returning",
      "set",
      "onConflictDoUpdate",
      "onConflictDoNothing",
    ]) {
      builder[name] = (...arguments__: unknown[]) => {
        record.methods.push({ name, arguments: arguments__ });
        return builder;
      };
    }
    builder["then"] = (
      resolve: (value: readonly unknown[]) => unknown,
      reject: (error: unknown) => unknown
    ) => Promise.resolve(rows).then(resolve, reject);
    return builder;
  };

  const executor: Record<string, unknown> = {};
  executor["select"] = (...arguments_: unknown[]) => {
    return query("select", arguments_, take(queues.select));
  };
  executor["insert"] = (...arguments_: unknown[]) => {
    return query("insert", arguments_, take(queues.insert));
  };
  executor["update"] = (...arguments_: unknown[]) => {
    return query("update", arguments_, take(queues.update));
  };
  executor["execute"] = async (statement: unknown) => {
    executed.push(statement);
    return { rows: take(queues.execute) };
  };
  executor["transaction"] = async (
    operation: (transaction: unknown) => Promise<unknown>,
    options?: unknown
  ) => {
    transactionOptions.push(options);
    try {
      const result = await operation(executor);
      lifecycle.commits += 1;
      return result;
    } catch (error) {
      lifecycle.rollbacks += 1;
      throw error;
    }
  };

  return {
    database: executor as unknown as DatabaseExecutor,
    executed,
    lifecycle,
    queries,
    transactionOptions,
  };
};

const methodValues = (
  fake: ReturnType<typeof scriptedDatabase>,
  kind: RecordedQuery["kind"]
): unknown[] => {
  return fake.queries
    .filter((record) => record.kind === kind)
    .flatMap((record) => {
      return record.methods
        .filter(({ name }) => name === "values")
        .map(({ arguments: [values] }) => values);
    });
};

const projectionFixture = (
  events: readonly PersistedWorkflowEvent[] = [EVENT],
  options: Readonly<{
    run?: Readonly<Record<string, unknown>>;
    snapshot?: Readonly<Record<string, unknown>>;
    journal?: readonly Readonly<Record<string, unknown>>[];
  }> = {}
): WorkflowProjection => {
  let previousHash = GENESIS_WORKFLOW_JOURNAL_HASH;
  const journal = events.map((event, index) => {
    const sequence = index + 1;
    const hash = hashWorkflowJournalEntryV1({ sequence, previousHash, event });
    const entry = {
      runId: "run-1",
      sequence,
      eventId: event.eventId,
      eventType: event.type,
      eventVersion: 1,
      event,
      occurredAt: new Date(event.occurredAt),
      previousHash,
      hash,
      requestHash: null,
    };
    previousHash = hash;
    return entry;
  });
  const run = {
    id: "run-1",
    ownerId: "owner-1",
    machineId: "darkfactory-pilot",
    machineVersion: 1,
    state: "draft",
    headSequence: journal.length,
    headHash: previousHash,
    createdAt: new Date("2026-07-29T12:00:00.000Z"),
    updatedAt: new Date("2026-07-29T12:00:00.000Z"),
    ...options.run,
  } as unknown as WorkflowRun;
  const snapshot = {
    runId: run.id,
    sequence: run.headSequence,
    machineId: run.machineId,
    machineVersion: run.machineVersion,
    state: run.state,
    context: {
      runId: run.id,
      ownerId: run.ownerId,
      attempts: 0,
      evidenceIds: [],
      messageCount: 0,
      pendingEffect: null,
    },
    journalHeadHash: run.headHash,
    effectHash: null,
    effectScope: null,
    updatedAt: run.updatedAt,
    ...options.snapshot,
  } as unknown as WorkflowSnapshot;
  return Object.freeze({
    run,
    snapshot,
    journal: Object.freeze(
      (options.journal ?? journal) as unknown as WorkflowJournalEntry[]
    ),
  });
};

const projectionSelects = (
  projection: WorkflowProjection
): ScriptedQueryResult[] => [
  [projection.run],
  [projection.snapshot],
  [...projection.journal],
];

const appendInput = (
  projection: WorkflowProjection = projectionFixture(),
  event: PersistedWorkflowEvent = SECOND_EVENT,
  overrides: Readonly<Record<string, unknown>> = {}
): AppendWorkflowInput => {
  const sequence = projection.run.headSequence + 1;
  const journalHeadHash = hashWorkflowJournalEntryV1({
    sequence,
    previousHash: projection.run.headHash,
    event,
  });
  return {
    runId: projection.run.id,
    ownerId: projection.run.ownerId,
    expectedSequence: projection.run.headSequence,
    expectedHeadHash: projection.run.headHash,
    event,
    snapshot: {
      machineId: "darkfactory-pilot",
      machineVersion: 1,
      state: projection.run.state,
      sequence,
      journalHeadHash,
      context: projection.snapshot.context,
      effectHash: null,
      effectScope: null,
    },
    ...overrides,
  } as AppendWorkflowInput;
};

const messageAppendInput = (
  projection: WorkflowProjection = projectionFixture(),
  overrides: Readonly<Record<string, unknown>> = {}
): AddWorkflowMessageAndAppendInput => {
  const currentCount = projection.snapshot.context["messageCount"];
  const append = appendInput(projection, SECOND_EVENT, {
    snapshot: {
      machineId: "darkfactory-pilot",
      machineVersion: 1,
      state: projection.run.state,
      sequence: projection.run.headSequence + 1,
      journalHeadHash: hashWorkflowJournalEntryV1({
        sequence: projection.run.headSequence + 1,
        previousHash: projection.run.headHash,
        event: SECOND_EVENT,
      }),
      context: {
        ...projection.snapshot.context,
        messageCount: typeof currentCount === "number" ? currentCount + 1 : 1,
      },
      effectHash: projection.snapshot.effectHash,
      effectScope: projection.snapshot.effectScope,
    },
  });
  return {
    id: "message-1",
    runId: projection.run.id,
    ownerId: projection.run.ownerId,
    authorId: "author-1",
    idempotencyKey: "message.key-1",
    content: " hello ",
    event: SECOND_EVENT,
    append,
    ...overrides,
  } as AddWorkflowMessageAndAppendInput;
};

const repositoryFor = (
  input: ScriptedDatabaseInput = {},
  options: Readonly<{ now?: () => Date; generateId?: () => string }> = {}
) => {
  const fake = scriptedDatabase(input);
  return {
    fake,
    repository: createWorkflowRepository(fake.database, options),
  };
};

const createInput = (
  projection: WorkflowProjection = projectionFixture(),
  overrides: Readonly<Record<string, unknown>> = {}
) => ({
  id: projection.run.id,
  ownerId: projection.run.ownerId,
  event: EVENT,
  snapshot: {
    machineId: "darkfactory-pilot" as const,
    machineVersion: 1 as const,
    state: projection.run.state,
    sequence: 1,
    journalHeadHash: projection.run.headHash,
    context: projection.snapshot.context,
    effectHash: projection.snapshot.effectHash,
    effectScope: projection.snapshot.effectScope,
  },
  ...overrides,
});

const cursorFor = (value: unknown): string => {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
};

describe("workflow persistence primitives", () => {
  it("canonicalizes nested objects deterministically without changing array order", () =>
    expect(
      canonicalWorkflowJson({
        z: [{ second: 2, first: 1 }],
        a: true,
      })
    ).toBe('{"a":true,"z":[{"first":1,"second":2}]}'));

  it("rejects cyclic, non-finite, and non-plain JSON values", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;

    for (const value of [
      cyclic,
      { amount: Number.NaN },
      { date: new Date() },
    ]) {
      expect(() => canonicalWorkflowJson(value)).toThrow(
        WorkflowPersistenceInputError
      );
    }
  });

  it("hashes the exact versioned machine, sequence, predecessor, and event material", () => {
    const material = canonicalWorkflowJson({
      machineId: "darkfactory-pilot",
      machineVersion: 1,
      sequence: 1,
      previousHash: GENESIS_WORKFLOW_JOURNAL_HASH,
      event: EVENT,
    });
    const expected = createHash("sha256").update(material).digest("hex");

    return expect(
      hashWorkflowJournalEntryV1({
        sequence: 1,
        previousHash: GENESIS_WORKFLOW_JOURNAL_HASH,
        event: EVENT,
      })
    ).toBe(expected);
  });

  it("round-trips a bounded opaque workflow run cursor with its immutable order key", () => {
    const key = {
      id: "run-1",
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
      state: "planning" as const,
    };

    const cursor = encodeWorkflowRunsCursor(key);

    expect(cursor.length).toBeLessThanOrEqual(256);
    return expect(decodeWorkflowRunsCursor(cursor)).toEqual(key);
  });

  it.each([
    "",
    "not-base64!",
    Buffer.from(
      JSON.stringify({
        v: 1,
        updatedAt: "2026-07-29T12:00:00.000Z",
        id: "",
        state: "planning",
      })
    ).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        v: 1,
        updatedAt: "2026-07-29T12:00:00.000Z",
        id: "run-1",
        state: "unknown",
      })
    ).toString("base64url"),
  ])("rejects malformed workflow run cursor %s", (cursor) => {
    return expect(() => decodeWorkflowRunsCursor(cursor)).toThrow(
      WorkflowPersistenceInputError
    );
  });

  it("round-trips a cursor without a state", () => {
    const key = {
      id: "run-unfiltered",
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
    };
    return expect(
      decodeWorkflowRunsCursor(encodeWorkflowRunsCursor(key))
    ).toEqual(key);
  });

  it.each([
    {
      id: "",
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
    },
    {
      id: "run-1",
      updatedAt: new Date(Number.NaN),
    },
    {
      id: "run-1",
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
      state: "unknown",
    },
    {
      id: "x".repeat(300),
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
    },
  ])("rejects an invalid cursor key %#", (key) => {
    return expect(() =>
      encodeWorkflowRunsCursor(
        key as Parameters<typeof encodeWorkflowRunsCursor>[0]
      )
    ).toThrow(WorkflowPersistenceInputError);
  });

  it.each([
    "A",
    "_w",
    Buffer.from("not-json").toString("base64url"),
    cursorFor(null),
    cursorFor([]),
    cursorFor("cursor"),
    cursorFor({ v: 1, id: "run-1", updatedAt: "2026-07-29T12:00:00.000Z" }),
    cursorFor({
      v: 2,
      id: "run-1",
      state: null,
      updatedAt: "2026-07-29T12:00:00.000Z",
    }),
    cursorFor({
      v: 1,
      id: 1,
      state: null,
      updatedAt: "2026-07-29T12:00:00.000Z",
    }),
    cursorFor({
      v: 1,
      id: "run-1",
      state: null,
      updatedAt: 1,
    }),
    cursorFor({
      v: 1,
      id: "run-1",
      state: null,
      updatedAt: "not-a-date",
    }),
    cursorFor({
      v: 1,
      id: "run-1",
      state: null,
      updatedAt: "2026-07-29T12:00:00Z",
    }),
    "x".repeat(257),
  ])("rejects every malformed cursor representation %#", (cursor) => {
    return expect(() => decodeWorkflowRunsCursor(cursor)).toThrow(
      WorkflowPersistenceInputError
    );
  });

  it("canonicalizes every strict JSON primitive and null-prototype object", () => {
    const record = Object.create(null) as Record<string, unknown>;
    record["b"] = null;
    record["a"] = [1, "two", false];
    return expect(canonicalWorkflowJson(record)).toBe(
      '{"a":[1,"two",false],"b":null}'
    );
  });

  it.each([undefined, 1n, Symbol("value"), () => undefined])(
    "rejects non-JSON primitive %#",
    (value) => {
      return expect(() => canonicalWorkflowJson(value)).toThrow(
        WorkflowPersistenceInputError
      );
    }
  );

  it("allows the same object in sibling branches while rejecting ancestor cycles", () => {
    const child = { value: 1 };
    return expect(canonicalWorkflowJson([child, child])).toBe(
      '[{"value":1},{"value":1}]'
    );
  });

  it.each([
    { previousHash: "A".repeat(64), sequence: 1 },
    { previousHash: GENESIS_WORKFLOW_JOURNAL_HASH, sequence: 0 },
    { previousHash: GENESIS_WORKFLOW_JOURNAL_HASH, sequence: 1.5 },
    { previousHash: GENESIS_WORKFLOW_JOURNAL_HASH, sequence: Number.NaN },
  ])(
    "rejects invalid journal hash material %#",
    ({ previousHash, sequence }) => {
      return expect(() =>
        hashWorkflowJournalEntryV1({
          previousHash,
          sequence,
          event: EVENT,
        })
      ).toThrow(WorkflowPersistenceInputError);
    }
  );

  it("builds one atomic SKIP LOCKED claim with bounded fenced leases", async () => {
    const execute = vi.fn(async (_statement: SQL) => ({ rows: [] }));
    const database = { execute } as unknown as DatabaseExecutor;
    const repository = createWorkflowRepository(database);

    await repository.claimDueEffects({
      handler: "omp",
      leaseOwner: "worker-a",
      limit: 7,
      leaseMilliseconds: 30_000,
    });

    expect(execute).toHaveBeenCalledOnce();
    const statement = execute.mock.calls[0]![0] as SQL;
    const compiled = new PgDialect().sqlToQuery(statement);
    expect(compiled.sql.toLowerCase()).toContain(
      "for no key update of effect skip locked"
    );
    expect(compiled.sql.toLowerCase()).toContain("fence = claimed.fence + 1");
    expect(compiled.sql.toLowerCase()).toContain("lease_expires_at is null");
    expect(compiled.sql.toLowerCase()).toContain("join lateral");
    expect(compiled.sql.toLowerCase()).toContain("workflow_journal");
    expect(compiled.sql.toLowerCase()).toContain("recovered as");
    expect(compiled.sql.toLowerCase()).toContain("workflow_runs");
    expect(compiled.sql.toLowerCase()).toContain("workflow_snapshots");
    expect(compiled.sql.toLowerCase()).toContain("payload ->> 'ownerid'");
    expect(compiled.sql.toLowerCase()).toContain("pendingeffect");
    expect(compiled.sql.toLowerCase()).toContain("stale as");
    expect(compiled.sql.toLowerCase()).toContain("staled as");
    expect(compiled.sql.toLowerCase()).toContain("implementationevidenceid");
    expect(compiled.sql.toLowerCase()).toContain("implement.succeeded");
    expect(compiled.sql.toLowerCase()).toContain("jsonb_set");
    return expect(compiled.params).toEqual(["omp", 7, "worker-a", 30_000]);
  });

  it("renews retained cleanup leases with the run, owner, and fence", async () => {
    const execute = vi.fn(async (_statement: SQL) => ({
      rows: [{ run_id: "run-1" }],
    }));
    const database = { execute } as unknown as DatabaseExecutor;
    const repository = createWorkflowRepository(database);

    await expect(
      repository.heartbeatRetainedResource({
        runId: "run-1",
        leaseOwner: "cleanup-worker",
        fence: 2,
        leaseMilliseconds: 30_000,
      })
    ).resolves.toBe(true);

    const statement = execute.mock.calls[0]![0] as SQL;
    const compiled = new PgDialect().sqlToQuery(statement);
    expect(compiled.sql.toLowerCase()).toContain(
      "update workflow_omp_resources"
    );
    expect(compiled.sql.toLowerCase()).toContain(
      "lease_expires_at > clock_timestamp()"
    );
    expect(compiled.sql.toLowerCase()).toContain(
      "cleanup_requested_at is not null"
    );
    return expect(compiled.params).toEqual([
      30_000,
      "run-1",
      "cleanup-worker",
      2,
    ]);
  });

  it("releases or reschedules a fenced cleanup lease without consuming attempts", async () => {
    const execute = vi.fn(async (_statement: SQL) => ({
      rows: [{ run_id: "run-1" }],
    }));
    const database = { execute } as unknown as DatabaseExecutor;
    const repository = createWorkflowRepository(database);
    const retryAt = new Date("2026-07-29T12:00:10.000Z");

    await expect(
      repository.releaseRetainedResource({
        runId: "run-1",
        leaseOwner: "cleanup-worker",
        fence: 2,
        retryAt,
      })
    ).resolves.toBe(true);

    const statement = execute.mock.calls[0]![0] as SQL;
    const compiled = new PgDialect().sqlToQuery(statement);
    expect(compiled.sql.toLowerCase()).toContain(
      "update workflow_omp_resources"
    );
    expect(compiled.sql.toLowerCase()).toContain(
      "cleanup_requested_at = coalesce"
    );
    expect(compiled.sql.toLowerCase()).not.toContain("attempt_count");
    return expect(compiled.params).toEqual([
      retryAt,
      "run-1",
      "cleanup-worker",
      2,
    ]);
  });

  it("rejects unsafe lease and claim bounds before touching the database", async () => {
    const execute = vi.fn();
    const database = { execute } as unknown as DatabaseExecutor;
    const repository = createWorkflowRepository(database);

    for (const input of [
      { handler: "omp", leaseOwner: "worker", limit: 0 },
      { handler: "omp", leaseOwner: "worker", limit: 101 },
      { handler: "omp", leaseOwner: "worker", leaseMilliseconds: 0 },
      { handler: "omp", leaseOwner: "worker", leaseMilliseconds: 300_001 },
    ]) {
      await expect(repository.claimDueEffects(input)).rejects.toThrow(
        WorkflowPersistenceInputError
      );
    }
    return expect(execute).not.toHaveBeenCalled();
  });

  it("maps immutable retained-resource cleanup claims with default bounds", async () => {
    const row = {
      run_id: "run-1",
      owner_id: "owner-1",
      evidence_id: "evidence-1",
      evidence_data: { workspaceId: "workspace-1" },
      lease_owner: "cleanup-worker",
      fence: "3",
    };
    const { fake, repository } = repositoryFor({ executes: [[row]] });

    const [claim] = await repository.claimRetainedResources({
      leaseOwner: "cleanup-worker",
    });

    expect(claim).toEqual({
      runId: "run-1",
      ownerId: "owner-1",
      evidenceId: "evidence-1",
      evidenceData: { workspaceId: "workspace-1" },
      leaseOwner: "cleanup-worker",
      fence: 3,
    });
    expect(Object.isFrozen(claim)).toBe(true);
    const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
    return expect(compiled.params).toEqual([8, "cleanup-worker", 30_000]);
  });

  it.each([
    { leaseOwner: "" },
    { leaseOwner: "cleanup-worker", limit: 0 },
    { leaseOwner: "cleanup-worker", limit: 33 },
    { leaseOwner: "cleanup-worker", leaseMilliseconds: 0 },
    { leaseOwner: "cleanup-worker", leaseMilliseconds: 300_001 },
  ])("rejects invalid retained-resource claim input %#", async (input) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.claimRetainedResources(input)
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.executed).toHaveLength(0);
  });

  it("releases a retained resource immediately when no retry date is supplied", async () => {
    const { fake, repository } = repositoryFor({ executes: [[]] });

    await expect(
      repository.releaseRetainedResource({
        runId: "run-1",
        leaseOwner: "cleanup-worker",
        fence: 2,
      })
    ).resolves.toBe(false);

    const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
    return expect(compiled.params).toEqual([
      null,
      "run-1",
      "cleanup-worker",
      2,
    ]);
  });

  it.each([null, new Date(Number.NaN)])(
    "rejects invalid retained-resource retry date %#",
    async (retryAt) => {
      const { fake, repository } = repositoryFor();
      await expect(
        repository.releaseRetainedResource({
          runId: "run-1",
          leaseOwner: "cleanup-worker",
          fence: 2,
          retryAt: retryAt as Date,
        })
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
      return expect(fake.executed).toHaveLength(0);
    }
  );

  it.each([
    [[{ run_id: "run-1" }], true],
    [[], false],
  ] as const)(
    "completes exactly one live retained-resource lease %#",
    async (rows, expected) => {
      const { repository } = repositoryFor({ executes: [rows] });
      return await expect(
        repository.completeRetainedResource({
          runId: "run-1",
          leaseOwner: "cleanup-worker",
          fence: 2,
        })
      ).resolves.toBe(expected);
    }
  );

  it.each([
    [[{ run_id: "run-1" }], true],
    [[], false],
  ] as const)(
    "fails exactly one live retained-resource lease %#",
    async (rows, expected) => {
      const { fake, repository } = repositoryFor({ executes: [rows] });
      await expect(
        repository.failRetainedResource({
          runId: "run-1",
          leaseOwner: "cleanup-worker",
          fence: 2,
          error: " cleanup failed ",
        })
      ).resolves.toBe(expected);
      const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
      return expect(compiled.params).toEqual([
        " cleanup failed ",
        "run-1",
        "cleanup-worker",
        2,
      ]);
    }
  );

  return it.each([
    [
      "completeRetainedResource",
      { runId: "", leaseOwner: "cleanup-worker", fence: 2 },
    ],
    ["completeRetainedResource", { runId: "run-1", leaseOwner: "", fence: 2 }],
    [
      "completeRetainedResource",
      { runId: "run-1", leaseOwner: "cleanup-worker", fence: 0 },
    ],
    [
      "failRetainedResource",
      { runId: "", leaseOwner: "cleanup-worker", fence: 2, error: "failure" },
    ],
    [
      "failRetainedResource",
      { runId: "run-1", leaseOwner: "", fence: 2, error: "failure" },
    ],
    [
      "failRetainedResource",
      {
        runId: "run-1",
        leaseOwner: "cleanup-worker",
        fence: 0,
        error: "failure",
      },
    ],
  ] as const)("validates cleanup mutation %s input", async (method, input) => {
    const { fake, repository } = repositoryFor();
    await expect(repository[method](input as never)).rejects.toBeInstanceOf(
      WorkflowPersistenceInputError
    );
    return expect(fake.executed).toHaveLength(0);
  });
});

describe("workflow projection reads", () => {
  it("returns null for a run outside the owner scope", async () => {
    const { fake, repository } = repositoryFor({ selects: [[]] });
    await expect(
      repository.findProjectionByOwner("run-1", "owner-1")
    ).resolves.toBeNull();
    return expect(fake.transactionOptions).toEqual([
      {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      },
    ]);
  });

  it("returns an immutable verified projection", async () => {
    const projection = projectionFixture();
    const { repository } = repositoryFor({
      selects: projectionSelects(projection),
    });
    const result = await repository.findProjectionByOwner("run-1", "owner-1");
    expect(result).toEqual(projection);
    expect(Object.isFrozen(result)).toBe(true);
    return expect(Object.isFrozen(result!.journal)).toBe(true);
  });

  it("rejects a projection with no snapshot", async () => {
    const projection = projectionFixture();
    const { repository } = repositoryFor({
      selects: [[projection.run], []],
    });
    return await expect(
      repository.findProjectionByOwner("run-1", "owner-1")
    ).rejects.toThrow("snapshot is missing");
  });

  it.each([
    projectionFixture([EVENT], { run: { machineId: "other-machine" } }),
    projectionFixture([EVENT], { run: { machineVersion: 2 } }),
    projectionFixture([EVENT], { run: { headSequence: 2 } }),
    projectionFixture([EVENT], {
      journal: [{ ...projectionFixture().journal[0]!, runId: "other-run" }],
    }),
    projectionFixture([EVENT], {
      journal: [{ ...projectionFixture().journal[0]!, sequence: 2 }],
    }),
    projectionFixture([EVENT], {
      journal: [
        { ...projectionFixture().journal[0]!, previousHash: "1".repeat(64) },
      ],
    }),
    projectionFixture([EVENT], {
      journal: [{ ...projectionFixture().journal[0]!, eventVersion: 2 }],
    }),
    projectionFixture([EVENT], {
      journal: [{ ...projectionFixture().journal[0]!, hash: "1".repeat(64) }],
    }),
    projectionFixture([EVENT], { run: { headHash: "1".repeat(64) } }),
    projectionFixture([EVENT], { snapshot: { runId: "other-run" } }),
    projectionFixture([EVENT], { snapshot: { sequence: 2 } }),
    projectionFixture([EVENT], {
      snapshot: { journalHeadHash: "1".repeat(64) },
    }),
    projectionFixture([EVENT], { snapshot: { machineId: "other-machine" } }),
    projectionFixture([EVENT], { snapshot: { machineVersion: 2 } }),
    projectionFixture([EVENT], { snapshot: { state: "planning" } }),
  ])(
    "fails closed for corrupted projection material %#",
    async (projection) => {
      const { repository } = repositoryFor({
        selects: projectionSelects(projection),
      });
      return await expect(
        repository.findProjectionByOwner("run-1", "owner-1")
      ).rejects.toBeInstanceOf(WorkflowProjectionIntegrityError);
    }
  );

  return it.each([
    ["", "owner-1"],
    ["run-1", ""],
  ])("validates projection ownership key %#", async (runId, ownerId) => {
    const { repository } = repositoryFor();
    return await expect(
      repository.findProjectionByOwner(runId, ownerId)
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
  });
});

describe("workflow creation", () => {
  it("atomically creates a run, journal, snapshot, and redacted effect", async () => {
    const now = new Date("2026-07-29T14:00:00.000Z");
    const corrected = projectionFixture([EVENT], {
      run: {
        id: "generated-run",
        createdAt: now,
        updatedAt: now,
      },
      snapshot: {
        runId: "generated-run",
        updatedAt: now,
      },
      journal: [
        {
          ...projectionFixture().journal[0]!,
          runId: "generated-run",
        },
      ],
    });
    const { fake, repository } = repositoryFor(
      {
        executes: [
          [],
          [],
          [],
          [
            {
              submission_count: "0",
              retry_after_seconds: null,
              owner_count: "0",
              global_count: "0",
            },
          ],
        ],
        inserts: [[], [], [], [{ id: "effect-1" }]],
        selects: projectionSelects(corrected),
      },
      {
        now: () => now,
        generateId: (() => {
          const ids = ["generated-run", "effect-1"];
          return () => ids.shift()!;
        })(),
      }
    );
    const result = await repository.createRun(
      createInput(corrected, {
        id: undefined,
        effects: [
          {
            handler: "omp",
            idempotencyKey: "effect-key",
            eventType: "workflow.effect",
            payload: { password: "never-store-this", value: 1 },
          },
        ],
      })
    );
    const values = methodValues(fake, "insert") as Record<string, unknown>[];
    expect(result).toEqual(corrected);
    expect(values).toHaveLength(4);
    expect(values[0]).toMatchObject({
      id: "generated-run",
      ownerId: "owner-1",
      headSequence: 1,
      createdAt: now,
    });
    expect(values[3]).toMatchObject({
      id: "effect-1",
      handler: "omp",
      idempotencyKey: "effect-key",
      availableAt: now,
      fence: 0,
    });
    expect(JSON.stringify(values[3]!["payload"])).not.toContain(
      "never-store-this"
    );
    return expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
  });

  it.each([
    {
      submission_count: "0",
      retry_after_seconds: null,
      owner_count: "0",
      global_count: "0",
    },
    {
      submission_count: 0,
      retry_after_seconds: null,
      owner_count: 0,
      global_count: 0,
    },
  ])(
    "creates a run with explicit identity for admission counts %#",
    async (admission) => {
      const projection = projectionFixture();
      const { fake, repository } = repositoryFor({
        executes: [[], [], [], [admission]],
        inserts: [[], [], []],
        selects: projectionSelects(projection),
      });
      await expect(
        repository.createRun(createInput(projection))
      ).resolves.toEqual(projection);
      return expect(methodValues(fake, "insert")).toHaveLength(3);
    }
  );

  it.each([
    { ownerId: " " },
    { event: { ...EVENT, type: "" } },
    { event: { ...EVENT, eventId: "" } },
    { event: { ...EVENT, eventVersion: 2 } },
    { event: { ...EVENT, machineVersion: 2 } },
    { event: { ...EVENT, occurredAt: "not-a-date" } },
    { event: { ...EVENT, password: "secret" } },
    { event: { ...EVENT, value: "x".repeat(49 * 1024) } },
    { snapshot: { ...createInput().snapshot, machineId: "other" } },
    { snapshot: { ...createInput().snapshot, machineVersion: 2 } },
    { snapshot: { ...createInput().snapshot, sequence: 2 } },
    {
      snapshot: { ...createInput().snapshot, journalHeadHash: "1".repeat(64) },
    },
    {
      snapshot: {
        ...createInput().snapshot,
        effectHash: "1".repeat(64),
        effectScope: null,
      },
    },
    {
      snapshot: {
        ...createInput().snapshot,
        effectHash: null,
        effectScope: "scope",
      },
    },
    {
      snapshot: {
        ...createInput().snapshot,
        effectHash: "invalid",
        effectScope: "scope",
      },
    },
    {
      snapshot: {
        ...createInput().snapshot,
        effectHash: "1".repeat(64),
        effectScope: " ",
      },
    },
    { snapshot: { ...createInput().snapshot, context: [] } },
    {
      snapshot: {
        ...createInput().snapshot,
        context: { value: "x".repeat(49 * 1024) },
      },
    },
    {
      snapshot: {
        ...createInput().snapshot,
        context: { token: "never-store-this" },
      },
    },
  ])("rejects invalid run persistence input %#", async (overrides) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.createRun(createInput(projectionFixture(), overrides))
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.queries).toHaveLength(0);
  });

  it.each([
    { handler: "", idempotencyKey: "key", eventType: "event", payload: {} },
    { handler: "omp", idempotencyKey: "", eventType: "event", payload: {} },
    { handler: "omp", idempotencyKey: "key", eventType: "", payload: {} },
    {
      handler: "omp",
      idempotencyKey: "key",
      eventType: "event",
      payload: {},
      availableAt: "invalid",
    },
    {
      handler: "omp",
      idempotencyKey: "key",
      eventType: "event",
      payload: {},
      availableAt: new Date(Number.NaN),
    },
    {
      handler: "omp",
      idempotencyKey: "key",
      eventType: "event",
      payload: [],
    },
  ])("rolls back invalid effects during run creation %#", async (effect) => {
    const { fake, repository } = repositoryFor({
      executes: [
        [],
        [],
        [],
        [
          {
            submission_count: "0",
            retry_after_seconds: null,
            owner_count: "0",
            global_count: "0",
          },
        ],
      ],
      inserts: [[], [], []],
    });
    await expect(
      repository.createRun(
        createInput(projectionFixture(), {
          effects: [effect],
        })
      )
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.lifecycle.rollbacks).toBe(1);
  });

  return it("rolls back when any persistence write fails", async () => {
    const failure = new Error("insert failed");
    const { fake, repository } = repositoryFor({
      executes: [
        [],
        [],
        [],
        [
          {
            submission_count: "0",
            retry_after_seconds: null,
            owner_count: "0",
            global_count: "0",
          },
        ],
      ],
      inserts: [failure],
    });
    await expect(repository.createRun(createInput())).rejects.toBe(failure);
    return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
  });
});

describe("workflow appends", () => {
  it("appends an event and advances the snapshot and run atomically", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const input = appendInput(before);
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[]],
      updates: [[after.snapshot], [after.run]],
    });
    const result = await repository.append(input);
    expect(result).toEqual({ duplicate: false, projection: after });
    expect(methodValues(fake, "insert")[0]).toMatchObject({
      runId: "run-1",
      sequence: 2,
      eventId: "event-2",
      previousHash: before.run.headHash,
      hash: after.run.headHash,
    });
    return expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
  });

  it("inserts a scheduled effect and fences unfinished effects on cancellation", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "cancelled" },
      snapshot: { state: "cancelled" },
    });
    const availableAt = new Date("2026-07-29T15:00:00.000Z");
    const input = appendInput(before, SECOND_EVENT, {
      snapshot: {
        ...appendInput(before).snapshot,
        state: "cancelled",
      },
      effects: [
        {
          id: "effect-1",
          handler: "omp",
          idempotencyKey: "effect-key",
          eventType: "workflow.effect",
          payload: { value: 1 },
          availableAt,
        },
      ],
    });
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[], [{ id: "effect-1" }]],
      updates: [[after.snapshot], [after.run], []],
    });
    await expect(repository.append(input)).resolves.toEqual({
      duplicate: false,
      projection: after,
    });
    expect(methodValues(fake, "insert")[1]).toMatchObject({
      id: "effect-1",
      availableAt,
    });
    return expect(
      fake.queries.filter(({ kind }) => kind === "update")
    ).toHaveLength(4);
  });

  it("returns the durable projection for an exact duplicate event", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const first = repositoryFor({
      executes: [[]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[]],
      updates: [[after.snapshot], [after.run]],
    });
    const input = appendInput(before);
    await first.repository.append(input);
    const requestHash = (
      methodValues(first.fake, "insert")[0] as Record<string, unknown>
    )["requestHash"];
    const duplicateEntry = {
      ...after.journal[1]!,
      requestHash,
    };
    const replay = repositoryFor({
      executes: [[]],
      selects: [[after.run], [duplicateEntry], ...projectionSelects(after)],
    });
    await expect(replay.repository.append(input)).resolves.toEqual({
      duplicate: true,
      projection: after,
    });
    return expect(
      replay.fake.queries.some(({ kind }) => kind === "update")
    ).toBe(false);
  });

  it.each([{ runId: "other-run" }, { requestHash: "1".repeat(64) }])(
    "rejects a conflicting duplicate event %#",
    async (conflict) => {
      const before = projectionFixture();
      const existing = {
        ...before.journal[0]!,
        eventId: SECOND_EVENT.eventId,
        ...conflict,
      };
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[before.run], [existing]],
      });
      await expect(
        repository.append(appendInput(before))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  it.each([{ expectedSequence: 2 }, { expectedHeadHash: "1".repeat(64) }])(
    "rejects a stale append predecessor %#",
    async (overrides) => {
      const before = projectionFixture();
      const { repository } = repositoryFor({
        executes: [[]],
        selects: [[before.run], []],
      });
      return await expect(
        repository.append(appendInput(before, SECOND_EVENT, overrides))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
    }
  );

  it("rejects an append for a run outside the owner scope", async () => {
    const { repository } = repositoryFor({
      executes: [[]],
      selects: [[]],
    });
    return await expect(
      repository.append(appendInput())
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
  });

  it.each([
    { runId: "" },
    { ownerId: "" },
    { expectedHeadHash: "invalid" },
    { expectedSequence: 0 },
    { expectedSequence: 1.5 },
  ])("validates append identity and predecessor %#", async (overrides) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.append(
        appendInput(projectionFixture(), SECOND_EVENT, overrides)
      )
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.executed).toHaveLength(0);
  });

  it.each([
    { handler: "", idempotencyKey: "key", eventType: "event", payload: {} },
    { handler: "omp", idempotencyKey: "", eventType: "event", payload: {} },
    { handler: "omp", idempotencyKey: "key", eventType: "", payload: {} },
    {
      handler: "omp",
      idempotencyKey: "key",
      eventType: "event",
      payload: {},
      availableAt: "not-a-date",
    },
    {
      handler: "omp",
      idempotencyKey: "key",
      eventType: "event",
      payload: {},
      availableAt: new Date(Number.NaN),
    },
  ])("rejects an invalid append effect %#", async (effect) => {
    const before = projectionFixture();
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[before.run]],
    });
    await expect(
      repository.append(
        appendInput(before, SECOND_EVENT, {
          effects: [effect],
        })
      )
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.lifecycle.rollbacks).toBe(1);
  });

  const invalidAppendedSnapshotOverrides: readonly UnknownRecord[] = [
    { sequence: 3 },
    { journalHeadHash: "1".repeat(64) },
    { machineId: "other-machine" },
    { machineVersion: 2 },
    { effectHash: "1".repeat(64), effectScope: null },
    { effectHash: null, effectScope: "scope" },
  ];
  it.each(invalidAppendedSnapshotOverrides)(
    "rejects an invalid appended snapshot %#",
    async (snapshotOverrides) => {
      const before = projectionFixture();
      const base = appendInput(before);
      const { repository } = repositoryFor({
        executes: [[]],
        selects: [[before.run], []],
      });
      return await expect(
        repository.append({
          ...base,
          snapshot: { ...base.snapshot, ...snapshotOverrides },
        })
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    }
  );

  it.each([
    { updates: [[], []] },
    { updates: [[projectionFixture([EVENT, SECOND_EVENT]).snapshot], []] },
  ])(
    "rolls back when an optimistic projection update loses %#",
    async ({ updates }) => {
      const before = projectionFixture();
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[before.run], []],
        inserts: [[]],
        updates,
      });
      await expect(
        repository.append(appendInput(before))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  return it("rolls back when effect idempotency conflicts", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[before.run], []],
      inserts: [[], []],
      updates: [[after.snapshot], [after.run]],
    });
    await expect(
      repository.append(
        appendInput(before, SECOND_EVENT, {
          effects: [
            {
              handler: "omp",
              idempotencyKey: "effect-key",
              eventType: "workflow.effect",
              payload: {},
            },
          ],
        })
      )
    ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
    return expect(fake.lifecycle.rollbacks).toBe(1);
  });
});

const approvalInput = (
  projection: WorkflowProjection = projectionFixture([], {
    run: {
      state: "planning",
      headSequence: 1,
      headHash: projectionFixture().run.headHash,
    },
    snapshot: {
      state: "planning",
      sequence: 1,
      journalHeadHash: projectionFixture().run.headHash,
      effectHash: "2".repeat(64),
      effectScope: "packages/db",
    },
    journal: projectionFixture().journal,
  }),
  overrides: Readonly<Record<string, unknown>> = {}
) => ({
  id: "approval-1",
  runId: projection.run.id,
  ownerId: projection.run.ownerId,
  machineId: "darkfactory-pilot" as const,
  machineVersion: 1 as const,
  eventVersion: 1 as const,
  snapshotSequence: projection.run.headSequence,
  journalHeadHash: projection.run.headHash,
  effectHash: projection.snapshot.effectHash!,
  effectScope: projection.snapshot.effectScope!,
  ...overrides,
});

describe("workflow owner-scoped lists", () => {
  it("lists bounded evidence and message pages", async () => {
    const evidence = { id: "evidence-1", runId: "run-1" };
    const message = { id: "message-1", runId: "run-1" };
    const evidenceRepository = repositoryFor({
      selects: [[{ evidence }]],
    }).repository;
    const messageRepository = repositoryFor({
      selects: [[{ message }]],
    }).repository;
    await expect(
      evidenceRepository.listEvidenceByOwner("run-1", "owner-1")
    ).resolves.toEqual({ items: [evidence], nextCursor: null });
    return await expect(
      messageRepository.listMessagesByOwner("run-1", "owner-1")
    ).resolves.toEqual({ items: [message], nextCursor: null });
  });

  it.each([
    ["listEvidenceByOwner", "", "owner-1"],
    ["listEvidenceByOwner", "run-1", ""],
    ["listMessagesByOwner", "", "owner-1"],
    ["listMessagesByOwner", "run-1", ""],
  ] as const)(
    "validates %s ownership input",
    async (method, runId, ownerId) => {
      const { repository } = repositoryFor();
      return await expect(
        repository[method](runId, ownerId)
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    }
  );

  it("lists unfiltered runs with the default page bound", async () => {
    const rows = [projectionFixture().run];
    const { fake, repository } = repositoryFor({ selects: [rows] });
    await expect(repository.listRunsByOwner("owner-1")).resolves.toEqual(rows);
    const limit = fake.queries[0]!.methods.find(({ name }) => name === "limit");
    return expect(limit?.arguments).toEqual([50]);
  });

  it("lists state-filtered runs after a known matching cursor", async () => {
    const updatedAt = new Date("2026-07-29T12:00:00.000Z");
    const cursor = encodeWorkflowRunsCursor({
      id: "run-cursor",
      updatedAt,
      state: "planning",
    });
    const rows = [{ ...projectionFixture().run, state: "planning" }];
    const { fake, repository } = repositoryFor({
      selects: [[{ id: "run-cursor" }], rows],
    });
    await expect(
      repository.listRunsByOwner("owner-1", {
        limit: 101,
        cursor,
        state: "planning",
      })
    ).resolves.toEqual(rows);
    expect(fake.queries).toHaveLength(2);
    const limit = fake.queries[1]!.methods.find(({ name }) => name === "limit");
    return expect(limit?.arguments).toEqual([101]);
  });

  it.each([
    ["", {}],
    ["owner-1", { limit: 0 }],
    ["owner-1", { limit: 102 }],
    ["owner-1", { limit: 1.5 }],
    ["owner-1", { state: "unknown" }],
  ])("rejects invalid run list input %#", async (ownerId, options) => {
    const { repository } = repositoryFor();
    return await expect(
      repository.listRunsByOwner(
        ownerId,
        options as Parameters<typeof repository.listRunsByOwner>[1]
      )
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
  });

  it("rejects a cursor from a different filter", async () => {
    const cursor = encodeWorkflowRunsCursor({
      id: "run-cursor",
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
      state: "planning",
    });
    const { repository } = repositoryFor();
    return await expect(
      repository.listRunsByOwner("owner-1", {
        cursor,
      })
    ).rejects.toThrow("does not match the requested state");
  });

  return it("rejects a cursor whose run is outside the owner scope", async () => {
    const cursor = encodeWorkflowRunsCursor({
      id: "run-cursor",
      updatedAt: new Date("2026-07-29T12:00:00.000Z"),
    });
    const { repository } = repositoryFor({ selects: [[]] });
    return await expect(
      repository.listRunsByOwner("owner-1", {
        cursor,
      })
    ).rejects.toThrow("workflow run cursor is invalid");
  });
});

describe("workflow approvals", () => {
  it("creates a pending approval bound to the current snapshot", async () => {
    const bound = projectionFixture([EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: "2".repeat(64),
        effectScope: "packages/db",
      },
    });
    const saved = { id: "generated-approval", status: "pending" };
    const { fake, repository } = repositoryFor(
      {
        executes: [[]],
        selects: [[bound.run], [bound.snapshot]],
        inserts: [[saved]],
      },
      {
        generateId: () => "generated-approval",
        now: () => new Date("2026-07-29T16:00:00.000Z"),
      }
    );
    await expect(
      repository.createApproval(
        approvalInput(bound, {
          id: undefined,
        })
      )
    ).resolves.toEqual(saved);
    return expect(methodValues(fake, "insert")[0]).toMatchObject({
      id: "generated-approval",
      status: "pending",
      snapshotSequence: 1,
      effectScope: "packages/db",
    });
  });

  it("preserves an explicit approval identifier", async () => {
    const bound = projectionFixture([EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: "2".repeat(64),
        effectScope: "packages/db",
      },
    });
    const saved = { id: "approval-explicit", status: "pending" };
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[bound.run], [bound.snapshot]],
      inserts: [[saved]],
    });
    await expect(
      repository.createApproval(
        approvalInput(bound, {
          id: "approval-explicit",
        })
      )
    ).resolves.toEqual(saved);
    return expect(methodValues(fake, "insert")[0]).toMatchObject({
      id: "approval-explicit",
    });
  });

  it.each([
    { effectScope: "" },
    { journalHeadHash: "invalid" },
    { effectHash: "invalid" },
  ])("validates approval binding input %#", async (overrides) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.createApproval(approvalInput(undefined, overrides))
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.executed).toHaveLength(0);
  });

  it("enforces approval ownership", async () => {
    const { repository } = repositoryFor({
      executes: [[]],
      selects: [[]],
    });
    return await expect(
      repository.createApproval(approvalInput())
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
  });

  return it.each([
    { snapshot: null },
    { input: { machineId: "other-machine" } },
    { input: { machineVersion: 2 } },
    { input: { eventVersion: 2 } },
    { input: { snapshotSequence: 2 } },
    { input: { journalHeadHash: "3".repeat(64) } },
    { snapshotOverrides: { sequence: 2 } },
    { snapshotOverrides: { journalHeadHash: "3".repeat(64) } },
    { snapshotOverrides: { effectHash: "3".repeat(64) } },
    { snapshotOverrides: { effectScope: "other-scope" } },
  ])(
    "rejects stale approval binding %#",
    async ({ snapshot, input, snapshotOverrides }) => {
      const bound = projectionFixture([EVENT], {
        run: { state: "planning" },
        snapshot: {
          state: "planning",
          effectHash: "2".repeat(64),
          effectScope: "packages/db",
        },
      });
      const persistedSnapshot =
        snapshot === null ? [] : [{ ...bound.snapshot, ...snapshotOverrides }];
      const { repository } = repositoryFor({
        executes: [[]],
        selects: [[bound.run], persistedSnapshot],
      });
      return await expect(
        repository.createApproval(approvalInput(bound, input))
      ).rejects.toBeInstanceOf(StaleWorkflowApprovalError);
    }
  );
});

describe("workflow evidence and messages", () => {
  it("adds trimmed, redacted evidence to an owned run", async () => {
    const projection = projectionFixture();
    const saved = {
      id: "generated-evidence",
      runId: projection.run.id,
      kind: "test.result",
      summary: "completed",
      data: { password: "[REDACTED]" },
    };
    const { fake, repository } = repositoryFor(
      {
        executes: [[]],
        selects: [[projection.run]],
        inserts: [[saved]],
      },
      {
        generateId: () => "generated-evidence",
        now: () => new Date("2026-07-29T17:00:00.000Z"),
      }
    );
    await expect(
      repository.addEvidence({
        runId: projection.run.id,
        ownerId: projection.run.ownerId,
        kind: " test.result ",
        summary: " completed ",
        data: { password: "never-store-this" },
      })
    ).resolves.toEqual(saved);
    const values = methodValues(fake, "insert")[0] as Record<string, unknown>;
    expect(values).toMatchObject({
      id: "generated-evidence",
      kind: "test.result",
      summary: "completed",
    });
    return expect(JSON.stringify(values["data"])).not.toContain(
      "never-store-this"
    );
  });

  const invalidEvidenceInputOverrides: readonly JsonRecord[] = [
    { kind: "" },
    { summary: "" },
    { summary: "x".repeat(4 * 1024 + 1) },
    { data: [] },
    { data: { value: "x".repeat(49 * 1024) } },
  ];
  it.each(invalidEvidenceInputOverrides)(
    "rejects invalid evidence input %#",
    async (overrides) => {
      const { repository } = repositoryFor();
      return await expect(
        repository.addEvidence({
          runId: "run-1",
          ownerId: "owner-1",
          kind: "result",
          summary: "summary",
          data: {},
          ...overrides,
        })
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    }
  );

  it("rejects evidence for a run outside the owner scope", async () => {
    const { repository } = repositoryFor({
      executes: [[]],
      selects: [[]],
    });
    return await expect(
      repository.addEvidence({
        id: "evidence-1",
        runId: "run-1",
        ownerId: "owner-1",
        kind: "result",
        summary: "summary",
        data: {},
      })
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
  });

  it("rolls back a duplicate evidence identifier", async () => {
    const failure = new Error("duplicate evidence");
    const projection = projectionFixture();
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[projection.run]],
      inserts: [failure],
    });
    await expect(
      repository.addEvidence({
        id: "evidence-1",
        runId: "run-1",
        ownerId: "owner-1",
        kind: "result",
        summary: "summary",
        data: {},
      })
    ).rejects.toBe(failure);
    return expect(fake.lifecycle.rollbacks).toBe(1);
  });

  it.each([
    { rows: [{ id: "evidence-1" }], expected: { id: "evidence-1" } },
    { rows: [], expected: null },
  ] as const)(
    "finds one owner-scoped evidence record or null",
    async ({ rows, expected }) => {
      const { repository } = repositoryFor({
        selects: [rows.map((evidence) => ({ evidence }))],
      });
      return await expect(
        repository.findEvidenceByOwner("evidence-1", "run-1", "owner-1")
      ).resolves.toEqual(expected);
    }
  );

  it.each([
    ["", "run-1", "owner-1"],
    ["evidence-1", "", "owner-1"],
    ["evidence-1", "run-1", ""],
  ])(
    "validates owner-scoped evidence lookup %#",
    async (id, runId, ownerId) => {
      const { fake, repository } = repositoryFor();
      await expect(
        repository.findEvidenceByOwner(id, runId, ownerId)
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
      return expect(fake.queries).toHaveLength(0);
    }
  );

  describe("atomic operator message append", () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      snapshot: {
        context: {
          ...before.snapshot.context,
          messageCount: 1,
        },
      },
    });
    const requestHash = createHash("sha256")
      .update(
        canonicalWorkflowJson({
          ownerId: "owner-1",
          runId: "run-1",
          authorId: "author-1",
          body: "hello",
        })
      )
      .digest("hex");
    const saved = {
      id: "message-1",
      runId: "run-1",
      idempotencyKey: "message.key-1",
      requestHash,
      authorId: "author-1",
      content: "hello",
      createdAt: new Date("2026-07-29T17:00:00.000Z"),
    };

    it("commits the message, journal event, snapshot count, and run head together", async () => {
      const { fake, repository } = repositoryFor(
        {
          executes: [[]],
          selects: [
            [before.run],
            [],
            [before.snapshot],
            [],
            ...projectionSelects(after),
          ],
          inserts: [[], [saved]],
          updates: [[after.snapshot], [after.run]],
        },
        {
          now: () => saved.createdAt,
        }
      );

      await expect(
        repository.addMessageAndAppend(messageAppendInput(before))
      ).resolves.toEqual({
        duplicate: false,
        message: saved,
        projection: after,
      });
      expect(after.snapshot.context["messageCount"]).toBe(1);
      expect(after.journal).toHaveLength(before.journal.length + 1);
      expect(after.journal.at(-1)?.event).toEqual(SECOND_EVENT);
      expect(methodValues(fake, "insert")).toEqual([
        expect.objectContaining({
          eventId: SECOND_EVENT.eventId,
          eventType: "OPERATOR_MESSAGE_ADDED",
        }),
        expect.objectContaining({
          id: "message-1",
          idempotencyKey: "message.key-1",
          content: "hello",
        }),
      ]);
      return expect(fake.lifecycle.commits).toBe(1);
    });

    it("returns the current post-message projection for an exact replay", async () => {
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [
          [after.run],
          [saved],
          [after.journal.at(-1)!],
          ...projectionSelects(after),
        ],
      });

      await expect(
        repository.addMessageAndAppend(
          messageAppendInput(after, {
            append: null,
          })
        )
      ).resolves.toEqual({
        duplicate: true,
        message: saved,
        projection: after,
      });
      expect(fake.queries.filter(({ kind }) => kind === "insert")).toHaveLength(
        0
      );
      expect(fake.queries.filter(({ kind }) => kind === "update")).toHaveLength(
        0
      );
      return expect(fake.lifecycle.commits).toBe(1);
    });

    it.each([
      { id: "other-message" },
      { requestHash: "1".repeat(64) },
      { authorId: "other-author" },
      { content: "other-content" },
    ])("rejects a conflicting replay %#", async (changes) => {
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[after.run], [{ ...saved, ...changes }]],
      });
      await expect(
        repository.addMessageAndAppend(
          messageAppendInput(after, {
            append: null,
          })
        )
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    });

    it("rejects a replay whose matching canonical event is missing", async () => {
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[after.run], [saved], []],
      });
      await expect(
        repository.addMessageAndAppend(
          messageAppendInput(after, {
            append: null,
          })
        )
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    });

    it.each(["completed", "cancelled"] as const)(
      "rejects a new message before inserting into a %s run",
      async (state) => {
        const terminal = projectionFixture([EVENT], {
          run: { state },
          snapshot: { state },
        });
        const { fake, repository } = repositoryFor({
          executes: [[]],
          selects: [[terminal.run], []],
        });
        await expect(
          repository.addMessageAndAppend(messageAppendInput(terminal))
        ).rejects.toBeInstanceOf(WorkflowRunTerminalError);
        expect(
          fake.queries.filter(({ kind }) => kind === "insert")
        ).toHaveLength(0);
        return expect(fake.lifecycle.rollbacks).toBe(1);
      }
    );

    it("rejects noncanonical operator snapshots and effects before any write", async () => {
      const canonical = messageAppendInput(before).append!;
      const invalidAppends = [
        {
          ...canonical,
          snapshot: {
            ...canonical.snapshot,
            context: before.snapshot.context,
          },
        },
        {
          ...canonical,
          snapshot: {
            ...canonical.snapshot,
            state: "planning" as const,
          },
        },
        {
          ...canonical,
          effects: [
            {
              handler: "unexpected",
              idempotencyKey: "unexpected",
              eventType: "unexpected",
              payload: {},
            },
          ],
        },
      ];
      for (const append of invalidAppends) {
        const { fake, repository } = repositoryFor({
          executes: [[]],
          selects: [[before.run], [], [before.snapshot]],
        });
        await expect(
          repository.addMessageAndAppend(
            messageAppendInput(before, {
              append,
            })
          )
        ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
        expect(
          fake.queries.filter(({ kind }) => kind === "insert")
        ).toHaveLength(0);
        expect(
          fake.queries.filter(({ kind }) => kind === "update")
        ).toHaveLength(0);
      }
    });

    it("allows the exact message cap and rejects the next fresh message", async () => {
      const atPenultimate = projectionFixture([EVENT], {
        snapshot: {
          context: {
            ...before.snapshot.context,
            messageCount: MAX_WORKFLOW_MESSAGES_PER_RUN - 1,
          },
        },
      });
      const atCap = projectionFixture([EVENT, SECOND_EVENT], {
        snapshot: {
          context: {
            ...before.snapshot.context,
            messageCount: MAX_WORKFLOW_MESSAGES_PER_RUN,
          },
        },
      });
      const allowed = repositoryFor({
        executes: [[]],
        selects: [
          [atPenultimate.run],
          [],
          [atPenultimate.snapshot],
          [],
          ...projectionSelects(atCap),
        ],
        inserts: [[], [saved]],
        updates: [[atCap.snapshot], [atCap.run]],
      });
      await expect(
        allowed.repository.addMessageAndAppend(
          messageAppendInput(atPenultimate)
        )
      ).resolves.toMatchObject({
        duplicate: false,
        projection: {
          snapshot: {
            context: { messageCount: MAX_WORKFLOW_MESSAGES_PER_RUN },
          },
        },
      });

      const rejected = repositoryFor({
        executes: [[]],
        selects: [[atCap.run], [], [atCap.snapshot]],
      });
      await expect(
        rejected.repository.addMessageAndAppend(messageAppendInput(atCap))
      ).rejects.toBeInstanceOf(WorkflowMessageCapacityError);
      expect(
        rejected.fake.queries.filter(({ kind }) => kind === "insert")
      ).toHaveLength(0);
      expect(
        rejected.fake.queries.filter(({ kind }) => kind === "update")
      ).toHaveLength(0);
      return expect(rejected.fake.lifecycle.rollbacks).toBe(1);
    });

    it("still returns an exact replay at the message cap", async () => {
      const atCap = projectionFixture([EVENT, SECOND_EVENT], {
        snapshot: {
          context: {
            ...before.snapshot.context,
            messageCount: MAX_WORKFLOW_MESSAGES_PER_RUN,
          },
        },
      });
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [
          [atCap.run],
          [saved],
          [atCap.journal.at(-1)!],
          ...projectionSelects(atCap),
        ],
      });
      await expect(
        repository.addMessageAndAppend(
          messageAppendInput(atCap, {
            append: null,
          })
        )
      ).resolves.toMatchObject({ duplicate: true });
      return expect(
        fake.queries.filter(({ kind }) => kind === "insert")
      ).toHaveLength(0);
    });

    it("rejects a message for a run outside the owner scope", async () => {
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[]],
      });
      await expect(
        repository.addMessageAndAppend(messageAppendInput())
      ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
      return expect(
        fake.queries.filter(({ kind }) => kind === "insert")
      ).toHaveLength(0);
    });

    it.each([
      {
        label: "journal",
        inserts: [new Error("journal failed")],
        updates: [],
        selects: [[before.run], [], [before.snapshot], []],
      },
      {
        label: "snapshot",
        inserts: [[]],
        updates: [[]],
        selects: [[before.run], [], [before.snapshot], []],
      },
      {
        label: "run head",
        inserts: [[]],
        updates: [[after.snapshot], []],
        selects: [[before.run], [], [before.snapshot], []],
      },
      {
        label: "message",
        inserts: [[], new Error("message failed")],
        updates: [[after.snapshot], [after.run]],
        selects: [
          [before.run],
          [],
          [before.snapshot],
          [],
          ...projectionSelects(after),
        ],
      },
    ])(
      "rolls back every write when the $label step fails",
      async ({ inserts, updates, selects }) => {
        const { fake, repository } = repositoryFor({
          executes: [[]],
          selects,
          inserts,
          updates,
        });
        await expect(
          repository.addMessageAndAppend(messageAppendInput(before))
        ).rejects.toBeInstanceOf(Error);
        expect(fake.lifecycle.rollbacks).toBe(1);
        return expect(fake.lifecycle.commits).toBe(0);
      }
    );

    it.each([
      { content: "" },
      { content: "x".repeat(8 * 1024 + 1) },
      { idempotencyKey: "" },
      { idempotencyKey: "x".repeat(129) },
      { idempotencyKey: "invalid key" },
      { event: { ...SECOND_EVENT, messageId: "other-message" } },
    ])("rejects invalid message input %#", async (overrides) => {
      const { repository } = repositoryFor();
      return await expect(
        repository.addMessageAndAppend(messageAppendInput(before, overrides))
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    });

    it.each([
      { runId: "other-run" },
      { ownerId: "other-owner" },
      { event: { ...SECOND_EVENT, occurredAt: "2026-07-29T12:02:00.000Z" } },
    ])(
      "rejects an append that does not match the operator message %#",
      async (appendChanges) => {
        const append = messageAppendInput(before).append!;
        const { fake, repository } = repositoryFor();
        await expect(
          repository.addMessageAndAppend(
            messageAppendInput(before, {
              append: { ...append, ...appendChanges },
            })
          )
        ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
        return expect(fake.queries).toHaveLength(0);
      }
    );

    it.each([undefined, -1, 1.5])(
      "rejects invalid durable message count %#",
      async (messageCount) => {
        const snapshot = {
          ...before.snapshot,
          context: {
            ...before.snapshot.context,
            messageCount,
          },
        };
        const { fake, repository } = repositoryFor({
          executes: [[]],
          selects: [[before.run], [], [snapshot]],
        });
        await expect(
          repository.addMessageAndAppend(messageAppendInput(before))
        ).rejects.toBeInstanceOf(WorkflowProjectionIntegrityError);
        return expect(fake.lifecycle.rollbacks).toBe(1);
      }
    );

    it("rejects a fresh operator message without its atomic append", async () => {
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[before.run], [], [before.snapshot]],
      });
      await expect(
        repository.addMessageAndAppend(
          messageAppendInput(before, {
            append: null,
          })
        )
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    });

    it("rejects an append that resolves as an exact duplicate", async () => {
      const seeded = repositoryFor({
        executes: [[]],
        selects: [
          [before.run],
          [],
          [before.snapshot],
          [],
          ...projectionSelects(after),
        ],
        inserts: [[], [saved]],
        updates: [[after.snapshot], [after.run]],
      });
      await seeded.repository.addMessageAndAppend(messageAppendInput(before));
      const journalEntry = methodValues(seeded.fake, "insert")[0];
      const duplicate = repositoryFor({
        executes: [[]],
        selects: [
          [before.run],
          [],
          [before.snapshot],
          [journalEntry],
          ...projectionSelects(after),
        ],
      });

      await expect(
        duplicate.repository.addMessageAndAppend(messageAppendInput(before))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      expect(duplicate.fake.lifecycle.rollbacks).toBe(1);

      const vanished = repositoryFor({
        executes: [[]],
        selects: [[before.run], [], [before.snapshot], [journalEntry]],
      });
      await expect(
        vanished.repository.addMessageAndAppend(messageAppendInput(before))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(vanished.fake.lifecycle.rollbacks).toBe(1);
    });

    return it("rolls back when the message insert returns no row", async () => {
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [
          [before.run],
          [],
          [before.snapshot],
          [],
          ...projectionSelects(after),
        ],
        inserts: [[], []],
        updates: [[after.snapshot], [after.run]],
      });
      await expect(
        repository.addMessageAndAppend(messageAppendInput(before))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    });
  });

  return;
});

describe("workflow outbox leases", () => {
  it("maps every claimed outbox column and applies default bounds", async () => {
    const occurredAt = new Date("2026-07-29T12:00:00.000Z");
    const availableAt = new Date("2026-07-29T12:01:00.000Z");
    const leaseExpiresAt = new Date("2026-07-29T12:02:00.000Z");
    const row = {
      id: "effect-1",
      event_type: "workflow.effect",
      aggregate_type: "workflow_run",
      aggregate_id: "run-1",
      payload: { value: 1 },
      occurred_at: occurredAt,
      published_at: null,
      attempt_count: 2,
      handler: "omp",
      idempotency_key: "effect-key",
      request_hash: "1".repeat(64),
      available_at: availableAt,
      lease_owner: "worker-1",
      lease_expires_at: leaseExpiresAt,
      fence: "3",
      last_error: null,
      dead_at: null,
    };
    const { fake, repository } = repositoryFor({ executes: [[row]] });
    await expect(
      repository.claimDueEffects({
        handler: "omp",
        leaseOwner: "worker-1",
      })
    ).resolves.toEqual([
      {
        id: "effect-1",
        eventType: "workflow.effect",
        aggregateType: "workflow_run",
        aggregateId: "run-1",
        payload: { value: 1 },
        occurredAt,
        publishedAt: null,
        attemptCount: 2,
        handler: "omp",
        idempotencyKey: "effect-key",
        requestHash: "1".repeat(64),
        availableAt,
        leaseOwner: "worker-1",
        leaseExpiresAt,
        fence: 3,
        lastError: null,
        deadAt: null,
      },
    ]);
    const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
    return expect(compiled.params).toEqual(["omp", 10, "worker-1", 30_000]);
  });

  it.each([
    { handler: "" },
    { leaseOwner: "" },
    { limit: 1.5 },
    { leaseMilliseconds: 1.5 },
  ])("validates claim identity and integer bounds %#", async (overrides) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.claimDueEffects({
        handler: "omp",
        leaseOwner: "worker-1",
        ...overrides,
      })
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.executed).toHaveLength(0);
  });

  it.each([
    [{ id: "effect-1" }, true],
    [[], false],
  ] as const)(
    "heartbeats only one matching live fence",
    async (rows, expected) => {
      const { fake, repository } = repositoryFor({
        executes: [Array.isArray(rows) ? rows : [rows]],
      });
      await expect(
        repository.heartbeatEffect({
          id: "effect-1",
          leaseOwner: "worker-1",
          fence: 2,
        })
      ).resolves.toBe(expected);
      const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
      return expect(compiled.params).toEqual([
        30_000,
        "effect-1",
        "worker-1",
        2,
      ]);
    }
  );

  it("uses an explicit heartbeat lease duration", async () => {
    const { fake, repository } = repositoryFor({ executes: [[]] });
    await repository.heartbeatEffect({
      id: "effect-1",
      leaseOwner: "worker-1",
      fence: 2,
      leaseMilliseconds: 300_000,
    });
    const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
    return expect(compiled.params[0]).toBe(300_000);
  });

  it.each([0, 300_001, 1.5])(
    "rejects invalid heartbeat lease duration %s",
    async (leaseMilliseconds) => {
      const { repository } = repositoryFor();
      return await expect(
        repository.heartbeatEffect({
          id: "effect-1",
          leaseOwner: "worker-1",
          fence: 2,
          leaseMilliseconds,
        })
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    }
  );

  it.each([
    [{ id: "effect-1" }, true],
    [[], false],
  ] as const)(
    "releases only one matching failed lease",
    async (rows, expected) => {
      const retryAt = new Date("2026-07-29T13:00:00.000Z");
      const { fake, repository } = repositoryFor({
        executes: [Array.isArray(rows) ? rows : [rows]],
      });
      await expect(
        repository.failEffect({
          id: "effect-1",
          leaseOwner: "worker-1",
          fence: 2,
          error: " temporary failure ",
          retryAt,
        })
      ).resolves.toBe(expected);
      const compiled = new PgDialect().sqlToQuery(fake.executed[0] as SQL);
      return expect(compiled.params).toEqual([
        " temporary failure ",
        retryAt,
        "effect-1",
        "worker-1",
        2,
      ]);
    }
  );

  return it.each(["", "x".repeat(4 * 1024 + 1)])(
    "rejects invalid failure text %#",
    async (error) => {
      const { fake, repository } = repositoryFor();
      await expect(
        repository.failEffect({
          id: "effect-1",
          leaseOwner: "worker-1",
          fence: 2,
          error,
          retryAt: new Date(),
        })
      ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
      return expect(fake.executed).toHaveLength(0);
    }
  );
});

const decisionInput = (
  projection: WorkflowProjection,
  overrides: Readonly<Record<string, unknown>> = {}
) => ({
  approval: {
    id: "approval-1",
    runId: projection.run.id,
    ownerId: projection.run.ownerId,
    decidedBy: "operator-1",
    decision: "granted" as const,
    reason: " approved ",
  },
  append: appendInput(projection),
  ...overrides,
});

const pendingApproval = (
  projection: WorkflowProjection,
  overrides: Readonly<Record<string, unknown>> = {}
) => ({
  id: "approval-1",
  runId: projection.run.id,
  status: "pending",
  machineId: "darkfactory-pilot",
  machineVersion: 1,
  eventVersion: 1,
  snapshotSequence: projection.run.headSequence,
  journalHeadHash: projection.run.headHash,
  effectHash: projection.snapshot.effectHash,
  effectScope: projection.snapshot.effectScope,
  decidedBy: null,
  decisionReason: null,
  decisionRequestHash: null,
  decidedAt: null,
  ...overrides,
});

describe("workflow approval decisions", () => {
  it("decides a current approval and appends the bound event atomically", async () => {
    const before = projectionFixture([EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: "2".repeat(64),
        effectScope: "packages/db",
      },
    });
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: null,
        effectScope: null,
      },
    });
    const decided = pendingApproval(before, {
      status: "granted",
      decidedBy: "operator-1",
    });
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [
        [before.run],
        [pendingApproval(before)],
        [],
        [before.snapshot],
        [],
        ...projectionSelects(after),
      ],
      updates: [[decided], [after.snapshot], [after.run]],
      inserts: [[]],
    });
    await expect(
      repository.decideApprovalAndAppend(decisionInput(before))
    ).resolves.toEqual({ duplicate: false, projection: after });
    const approvalUpdate = fake.queries
      .find(({ kind }) => kind === "update")!
      .methods.find(({ name }) => name === "set")!.arguments[0] as Record<
      string,
      unknown
    >;
    expect(approvalUpdate).toMatchObject({
      status: "granted",
      decidedBy: "operator-1",
      decisionReason: "approved",
    });
    return expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
  });

  it("returns an exact durable approval-decision replay", async () => {
    const before = projectionFixture([EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: "2".repeat(64),
        effectScope: "packages/db",
      },
    });
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning" },
    });
    const seed = repositoryFor({
      executes: [[]],
      selects: [
        [before.run],
        [pendingApproval(before)],
        [],
        [before.snapshot],
        [],
        ...projectionSelects(after),
      ],
      updates: [
        [pendingApproval(before, { status: "granted" })],
        [after.snapshot],
        [after.run],
      ],
      inserts: [[]],
    });
    const input = decisionInput(before);
    await seed.repository.decideApprovalAndAppend(input);
    const decisionRequestHash = (
      seed.fake.queries
        .find(({ kind }) => kind === "update")!
        .methods.find(({ name }) => name === "set")!.arguments[0] as Record<
        string,
        unknown
      >
    )["decisionRequestHash"];
    const existingEvent = {
      ...after.journal[1]!,
      runId: before.run.id,
      event: SECOND_EVENT,
    };
    const replay = repositoryFor({
      executes: [[]],
      selects: [
        [after.run],
        [
          pendingApproval(before, {
            status: "granted",
            decidedBy: "operator-1",
            decisionRequestHash,
          }),
        ],
        [existingEvent],
        ...projectionSelects(after),
      ],
    });
    return await expect(
      replay.repository.decideApprovalAndAppend(input)
    ).resolves.toEqual({ duplicate: true, projection: after });
  });

  it("distinguishes every conflicting approval-decision replay field", async () => {
    const before = projectionFixture([EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: "2".repeat(64),
        effectScope: "packages/db",
      },
    });
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning" },
    });
    const input = decisionInput(before);
    const seed = repositoryFor({
      executes: [[]],
      selects: [
        [before.run],
        [pendingApproval(before)],
        [],
        [before.snapshot],
        [],
        ...projectionSelects(after),
      ],
      updates: [
        [pendingApproval(before, { status: "granted" })],
        [after.snapshot],
        [after.run],
      ],
      inserts: [[]],
    });
    await seed.repository.decideApprovalAndAppend(input);
    const decisionRequestHash = (
      seed.fake.queries
        .find(({ kind }) => kind === "update")!
        .methods.find(({ name }) => name === "set")!.arguments[0] as Record<
        string,
        unknown
      >
    )["decisionRequestHash"];
    const exactApproval = pendingApproval(before, {
      status: "granted",
      decidedBy: "operator-1",
      decisionRequestHash,
    });
    const exactEvent = {
      ...after.journal[1]!,
      runId: before.run.id,
      event: SECOND_EVENT,
    };
    const conflicts = [
      {
        approval: { ...exactApproval, decidedBy: "other-operator" },
        event: exactEvent,
      },
      {
        approval: { ...exactApproval, decisionRequestHash: "1".repeat(64) },
        event: exactEvent,
      },
      { approval: exactApproval, event: null },
      {
        approval: exactApproval,
        event: { ...exactEvent, runId: "other-run" },
      },
      {
        approval: exactApproval,
        event: {
          ...exactEvent,
          event: { ...SECOND_EVENT, messageId: "other" },
        },
      },
    ];
    for (const conflict of conflicts) {
      const { repository } = repositoryFor({
        executes: [[]],
        selects: [
          [before.run],
          [conflict.approval],
          conflict.event === null ? [] : [conflict.event],
          [before.snapshot],
        ],
      });
      await expect(
        repository.decideApprovalAndAppend(input)
      ).rejects.toBeInstanceOf(StaleWorkflowApprovalError);
    }
  });

  it.each([
    { approval: { id: "" } },
    { approval: { runId: "" } },
    { approval: { ownerId: "" } },
    { approval: { decidedBy: "" } },
    { append: { expectedHeadHash: "invalid" } },
    { append: { expectedSequence: 0 } },
    { approval: { reason: "" } },
  ])("validates approval decision input %#", async (changes) => {
    const before = projectionFixture();
    const base = decisionInput(before);
    const input = {
      approval: { ...base.approval, ...(changes.approval ?? {}) },
      append: { ...base.append, ...(changes.append ?? {}) },
    };
    const { fake, repository } = repositoryFor();
    await expect(
      repository.decideApprovalAndAppend(input)
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.executed).toHaveLength(0);
  });

  it.each([
    { append: { runId: "other-run" } },
    { append: { ownerId: "other-owner" } },
  ])(
    "requires decision and append to identify one owned run %#",
    async (changes) => {
      const before = projectionFixture();
      const base = decisionInput(before);
      const { repository } = repositoryFor();
      return await expect(
        repository.decideApprovalAndAppend({
          ...base,
          append: { ...base.append, ...changes.append },
        })
      ).rejects.toThrow("must identify the same owned run");
    }
  );

  it.each([
    { approval: null },
    { approvalOverrides: { status: "rejected" } },
    { snapshot: null },
    { approvalOverrides: { snapshotSequence: 2 } },
    { approvalOverrides: { journalHeadHash: "3".repeat(64) } },
    { snapshotOverrides: { sequence: 2 } },
    { snapshotOverrides: { journalHeadHash: "3".repeat(64) } },
    { snapshotOverrides: { effectHash: "3".repeat(64) } },
    { snapshotOverrides: { effectScope: "other-scope" } },
  ])(
    "rejects every stale approval decision binding %#",
    async ({ approval, approvalOverrides, snapshot, snapshotOverrides }) => {
      const before = projectionFixture([EVENT], {
        run: { state: "planning" },
        snapshot: {
          state: "planning",
          effectHash: "2".repeat(64),
          effectScope: "packages/db",
        },
      });
      const approvalRows =
        approval === null ? [] : [pendingApproval(before, approvalOverrides)];
      const snapshotRows =
        snapshot === null ? [] : [{ ...before.snapshot, ...snapshotOverrides }];
      const { fake, repository } = repositoryFor({
        executes: [[]],
        selects: [[before.run], approvalRows, [], snapshotRows],
      });
      await expect(
        repository.decideApprovalAndAppend(decisionInput(before))
      ).rejects.toBeInstanceOf(StaleWorkflowApprovalError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  return it("rolls back when a concurrent decision wins the update", async () => {
    const before = projectionFixture([EVENT], {
      run: { state: "planning" },
      snapshot: {
        state: "planning",
        effectHash: "2".repeat(64),
        effectScope: "packages/db",
      },
    });
    const { fake, repository } = repositoryFor({
      executes: [[]],
      selects: [[before.run], [pendingApproval(before)], [], [before.snapshot]],
      updates: [[]],
    });
    await expect(
      repository.decideApprovalAndAppend(decisionInput(before))
    ).rejects.toBeInstanceOf(StaleWorkflowApprovalError);
    return expect(fake.lifecycle.rollbacks).toBe(1);
  });
});

const finalizationInput = (
  projection: WorkflowProjection = projectionFixture(),
  terminal: "completed" | "dead" = "completed",
  overrides: Readonly<Record<string, unknown>> = {}
) => ({
  id: "effect-1",
  leaseOwner: "worker-1",
  fence: 2,
  ownerId: projection.run.ownerId,
  terminal,
  ...(terminal === "dead" ? { error: " effect failed " } : {}),
  append: appendInput(projection),
  evidence: {
    id: "evidence-effect-1",
    runId: projection.run.id,
    ownerId: projection.run.ownerId,
    kind: terminal === "completed" ? "effect.succeeded" : "effect.failed",
    summary:
      terminal === "completed" ? " effect succeeded " : " effect failed ",
    data: { effectId: "effect-1" },
  },
  ...overrides,
});

describe("workflow effect finalization", () => {
  it.each([
    ["completed", null],
    ["dead", "effect failed"],
  ] as const)(
    "atomically applies a %s finalization",
    async (terminal, expectedError) => {
      const before = projectionFixture();
      const after = projectionFixture([EVENT, SECOND_EVENT]);
      const { fake, repository } = repositoryFor({
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after)],
        inserts: [[], [{ id: "evidence-effect-1" }]],
        updates: [[after.snapshot], [after.run]],
      });
      await expect(
        repository.finalizeEffect(finalizationInput(before, terminal))
      ).resolves.toEqual({ status: "applied", projection: after });
      const finalizedSql = new PgDialect().sqlToQuery(fake.executed[1] as SQL);
      expect(finalizedSql.params).toContain("effect-1");
      if (expectedError === null) {
        expect(finalizedSql.sql).toContain("published_at");
      } else {
        expect(finalizedSql.params).toContain(expectedError);
        expect(finalizedSql.sql).toContain("dead_at");
      }
      const evidence = methodValues(fake, "insert")[1] as Record<
        string,
        unknown
      >;
      expect(evidence).toMatchObject({
        id: "evidence-effect-1",
        kind: `effect.${terminal === "completed" ? "succeeded" : "failed"}`,
        summary: `effect ${terminal === "completed" ? "succeeded" : "failed"}`,
      });
      return expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
    }
  );

  it("persists an immutable retained resource for implementation evidence", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const timestamp = new Date("2026-07-29T18:00:00.000Z");
    const { fake, repository } = repositoryFor(
      {
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after)],
        inserts: [[], [{ id: "evidence-effect-1" }], [{ runId: "run-1" }]],
        updates: [[after.snapshot], [after.run]],
      },
      {
        now: () => timestamp,
      }
    );
    await expect(
      repository.finalizeEffect(
        finalizationInput(before, "completed", {
          evidence: {
            ...finalizationInput(before).evidence,
            kind: "implement.succeeded",
          },
        })
      )
    ).resolves.toEqual({ status: "applied", projection: after });
    return expect(methodValues(fake, "insert")[2]).toEqual({
      runId: "run-1",
      ownerId: "owner-1",
      evidenceId: "evidence-effect-1",
      fence: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });

  it("accepts an idempotent retained-resource insert conflict", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const { repository } = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [
        [before.run],
        [],
        ...projectionSelects(after),
        [{ ownerId: "owner-1", evidenceId: "evidence-effect-1" }],
      ],
      inserts: [[], [{ id: "evidence-effect-1" }], []],
      updates: [[after.snapshot], [after.run]],
    });
    return await expect(
      repository.finalizeEffect(
        finalizationInput(before, "completed", {
          evidence: {
            ...finalizationInput(before).evidence,
            kind: "implement.succeeded",
          },
        })
      )
    ).resolves.toEqual({ status: "applied", projection: after });
  });

  it.each([
    { rows: [] },
    { rows: [{ ownerId: "other-owner", evidenceId: "evidence-effect-1" }] },
    { rows: [{ ownerId: "owner-1", evidenceId: "other-evidence" }] },
  ])(
    "rejects a conflicting retained-resource insert %#",
    async ({ rows: resourceRows }) => {
      const before = projectionFixture();
      const after = projectionFixture([EVENT, SECOND_EVENT]);
      const { fake, repository } = repositoryFor({
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after), resourceRows],
        inserts: [[], [{ id: "evidence-effect-1" }], []],
        updates: [[after.snapshot], [after.run]],
      });
      await expect(
        repository.finalizeEffect(
          finalizationInput(before, "completed", {
            evidence: {
              ...finalizationInput(before).evidence,
              kind: "implement.succeeded",
            },
          })
        )
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  it("acknowledges an exact already-applied durable finalization", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const seed = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[], [{ id: "evidence-effect-1" }]],
      updates: [[after.snapshot], [after.run]],
    });
    const input = finalizationInput(before);
    await seed.repository.finalizeEffect(input);
    const journalValues = methodValues(seed.fake, "insert")[0] as Record<
      string,
      unknown
    >;
    const evidenceValues = methodValues(seed.fake, "insert")[1] as Record<
      string,
      unknown
    >;
    const durable = projectionFixture([EVENT, SECOND_EVENT], {
      journal: [
        after.journal[0]!,
        { ...after.journal[1]!, requestHash: journalValues["requestHash"] },
      ],
    });
    const replay = repositoryFor({
      executes: [[], []],
      selects: [
        [durable.run],
        [{ id: "effect-1" }],
        ...projectionSelects(durable),
        [
          {
            id: "evidence-effect-1",
            runId: "run-1",
            requestHash: evidenceValues["requestHash"],
          },
        ],
      ],
    });
    return await expect(
      replay.repository.finalizeEffect(input)
    ).resolves.toEqual({
      status: "already-applied",
      projection: durable,
    });
  });

  it.each([
    { terminalRows: [] },
    { terminalRows: [{ id: "effect-1" }], projectionRows: [[]] },
  ])(
    "returns stale when no matching durable finalization exists %#",
    async ({ terminalRows, projectionRows }) => {
      const before = projectionFixture();
      const { repository } = repositoryFor({
        executes: [[], []],
        selects: [[before.run], terminalRows, ...(projectionRows ?? [])],
      });
      return await expect(
        repository.finalizeEffect(finalizationInput(before))
      ).resolves.toEqual({ status: "stale", projection: null });
    }
  );

  it("checks dead-at durability for a stale dead finalization", async () => {
    const before = projectionFixture();
    const { fake, repository } = repositoryFor({
      executes: [[], []],
      selects: [[before.run], []],
    });
    await expect(
      repository.finalizeEffect(finalizationInput(before, "dead"))
    ).resolves.toEqual({ status: "stale", projection: null });
    const terminalLookup = fake.queries.filter(
      ({ kind }) => kind === "select"
    )[1]!;
    const where = terminalLookup.methods.find(({ name }) => name === "where")!
      .arguments[0] as SQL;
    const compiled = new PgDialect().sqlToQuery(where).sql.toLowerCase();
    expect(compiled).toContain('"dead_at" is not null');
    return expect(compiled).not.toContain('"published_at" is not null');
  });

  it.each([
    { journal: [projectionFixture().journal[0]!] },
    {
      journal: [
        projectionFixture().journal[0]!,
        {
          ...projectionFixture([EVENT, SECOND_EVENT]).journal[1]!,
          requestHash: "1".repeat(64),
        },
      ],
    },
  ])("rejects a conflicting durable terminal event %#", async ({ journal }) => {
    const before = projectionFixture();
    const durable = projectionFixture(
      journal.length === 1 ? [EVENT] : [EVENT, SECOND_EVENT],
      { journal }
    );
    const { repository } = repositoryFor({
      executes: [[], []],
      selects: [
        [before.run],
        [{ id: "effect-1" }],
        ...projectionSelects(durable),
      ],
    });
    return await expect(
      repository.finalizeEffect(finalizationInput(before))
    ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
  });

  const conflictingDurableFinalizationEvidenceCases: readonly ScriptedQueryCase[] =
    [
      { rows: [] },
      {
        rows: [{ id: "evidence-effect-1", requestHash: "1".repeat(64) }],
      },
    ];
  it.each(conflictingDurableFinalizationEvidenceCases)(
    "rejects conflicting durable finalization evidence %#",
    async ({ rows: evidenceRows }) => {
      const before = projectionFixture();
      const after = projectionFixture([EVENT, SECOND_EVENT]);
      const seed = repositoryFor({
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after)],
        inserts: [[], [{ id: "evidence-effect-1" }]],
        updates: [[after.snapshot], [after.run]],
      });
      const input = finalizationInput(before);
      await seed.repository.finalizeEffect(input);
      const requestHash = (
        methodValues(seed.fake, "insert")[0] as Record<string, unknown>
      )["requestHash"];
      const durable = projectionFixture([EVENT, SECOND_EVENT], {
        journal: [after.journal[0]!, { ...after.journal[1]!, requestHash }],
      });
      const { repository } = repositoryFor({
        executes: [[], []],
        selects: [
          [durable.run],
          [{ id: "effect-1" }],
          ...projectionSelects(durable),
          evidenceRows,
        ],
      });
      return await expect(
        repository.finalizeEffect(input)
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
    }
  );

  it("accepts an idempotent evidence insert conflict during first finalization", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const seed = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[], [{ id: "evidence-effect-1" }]],
      updates: [[after.snapshot], [after.run]],
    });
    await seed.repository.finalizeEffect(finalizationInput(before));
    const finalizationRequestHash = (
      methodValues(seed.fake, "insert")[1] as Record<string, unknown>
    )["requestHash"];
    const replay = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [
        [before.run],
        [],
        ...projectionSelects(after),
        [
          {
            id: "evidence-effect-1",
            runId: "run-1",
            requestHash: finalizationRequestHash,
          },
        ],
      ],
      inserts: [[], []],
      updates: [[after.snapshot], [after.run]],
    });
    return await expect(
      replay.repository.finalizeEffect(finalizationInput(before))
    ).resolves.toEqual({ status: "applied", projection: after });
  });

  const conflictingFirstFinalizationEvidenceCases: readonly ScriptedQueryCase[] =
    [
      { rows: [] },
      {
        rows: [{ id: "evidence-effect-1", requestHash: "1".repeat(64) }],
      },
    ];
  it.each(conflictingFirstFinalizationEvidenceCases)(
    "rolls back a conflicting first-finalization evidence insert %#",
    async ({ rows: evidenceRows }) => {
      const before = projectionFixture();
      const after = projectionFixture([EVENT, SECOND_EVENT]);
      const { fake, repository } = repositoryFor({
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after), evidenceRows],
        inserts: [[], []],
        updates: [[after.snapshot], [after.run]],
      });
      await expect(
        repository.finalizeEffect(finalizationInput(before))
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  it.each([
    { id: "" },
    { leaseOwner: "" },
    { ownerId: "" },
    { fence: 0 },
    { fence: 1.5 },
    { append: { runId: "" } },
    { append: { expectedHeadHash: "invalid" } },
    { append: { expectedSequence: 0 } },
    { evidence: { id: "" } },
    { evidence: { kind: "" } },
    { evidence: { summary: "" } },
    { evidence: { data: [] } },
  ])("validates finalization input %#", async (changes) => {
    const before = projectionFixture();
    const base = finalizationInput(before);
    const input = {
      ...base,
      ...changes,
      append: { ...base.append, ...(changes.append ?? {}) },
      evidence: { ...base.evidence, ...(changes.evidence ?? {}) },
    };
    const { fake, repository } = repositoryFor();
    await expect(
      repository.finalizeEffect(
        input as Parameters<typeof repository.finalizeEffect>[0]
      )
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.executed).toHaveLength(0);
  });

  it.each([
    { evidence: { runId: "other-run" } },
    { append: { ownerId: "other-owner" } },
    { evidence: { ownerId: "other-owner" } },
  ])(
    "requires finalization artifacts to identify one owned run %#",
    async (changes) => {
      const before = projectionFixture();
      const base = finalizationInput(before);
      const { repository } = repositoryFor();
      return await expect(
        repository.finalizeEffect({
          ...base,
          append: { ...base.append, ...(changes.append ?? {}) },
          evidence: { ...base.evidence, ...(changes.evidence ?? {}) },
        })
      ).rejects.toThrow("must identify one owned run");
    }
  );

  it("requires terminal error text for a dead effect", async () => {
    const input = finalizationInput(projectionFixture(), "dead", {
      error: undefined,
    });
    const { repository } = repositoryFor();
    return await expect(
      repository.finalizeEffect(input)
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
  });

  it("rejects finalization outside the owner scope", async () => {
    const { repository } = repositoryFor({
      executes: [[]],
      selects: [[]],
    });
    return await expect(
      repository.finalizeEffect(finalizationInput())
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
  });

  it("creates an approval bound to the finalized projection", async () => {
    const before = projectionFixture();
    const effectHash = "4".repeat(64);
    const effectScope = "packages/db";
    const append = appendInput(before);
    const boundAppend = {
      ...append,
      snapshot: {
        ...append.snapshot,
        state: "planning" as const,
        effectHash,
        effectScope,
      },
    };
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning", effectHash, effectScope },
    });
    const approval = {
      id: "approval-finalized",
      runId: "run-1",
      ownerId: "owner-1",
      machineId: "darkfactory-pilot" as const,
      machineVersion: 1 as const,
      eventVersion: 1 as const,
      snapshotSequence: 2,
      journalHeadHash: after.run.headHash,
      effectHash,
      effectScope,
    };
    const { fake, repository } = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [
        [],
        [{ id: "evidence-effect-1" }],
        [{ id: "approval-finalized" }],
      ],
      updates: [[after.snapshot], [after.run]],
    });
    await expect(
      repository.finalizeEffect(
        finalizationInput(before, "completed", {
          append: boundAppend,
          approval,
        })
      )
    ).resolves.toEqual({ status: "applied", projection: after });
    return expect(methodValues(fake, "insert")[2]).toMatchObject({
      id: "approval-finalized",
      status: "pending",
      snapshotSequence: 2,
      effectHash,
    });
  });

  it.each([
    { runId: "other-run" },
    { ownerId: "other-owner" },
    { machineId: "other-machine" },
    { machineVersion: 2 },
    { eventVersion: 2 },
    { snapshotSequence: 3 },
    { journalHeadHash: "5".repeat(64) },
    { effectHash: "5".repeat(64) },
    { effectScope: "other-scope" },
  ])(
    "rolls back an approval not bound to the finalized projection %#",
    async (approvalChanges) => {
      const before = projectionFixture();
      const effectHash = "4".repeat(64);
      const effectScope = "packages/db";
      const baseAppend = appendInput(before);
      const append = {
        ...baseAppend,
        snapshot: {
          ...baseAppend.snapshot,
          state: "planning" as const,
          effectHash,
          effectScope,
        },
      };
      const after = projectionFixture([EVENT, SECOND_EVENT], {
        run: { state: "planning" },
        snapshot: { state: "planning", effectHash, effectScope },
      });
      const approval = {
        id: "approval-finalized",
        runId: "run-1",
        ownerId: "owner-1",
        machineId: "darkfactory-pilot" as const,
        machineVersion: 1 as const,
        eventVersion: 1 as const,
        snapshotSequence: 2,
        journalHeadHash: after.run.headHash,
        effectHash,
        effectScope,
        ...approvalChanges,
      };
      const { fake, repository } = repositoryFor({
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after)],
        inserts: [[], [{ id: "evidence-effect-1" }]],
        updates: [[after.snapshot], [after.run]],
      });
      await expect(
        repository.finalizeEffect(
          finalizationInput(before, "completed", {
            append,
            approval,
          })
        )
      ).rejects.toBeInstanceOf(StaleWorkflowApprovalError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  it("accepts an exact approval insert conflict", async () => {
    const before = projectionFixture();
    const effectHash = "4".repeat(64);
    const effectScope = "packages/db";
    const baseAppend = appendInput(before);
    const append = {
      ...baseAppend,
      snapshot: {
        ...baseAppend.snapshot,
        state: "planning" as const,
        effectHash,
        effectScope,
      },
    };
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning", effectHash, effectScope },
    });
    const approval = {
      id: "approval-finalized",
      runId: "run-1",
      ownerId: "owner-1",
      machineId: "darkfactory-pilot" as const,
      machineVersion: 1 as const,
      eventVersion: 1 as const,
      snapshotSequence: 2,
      journalHeadHash: after.run.headHash,
      effectHash,
      effectScope,
    };
    const { repository } = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after), [approval]],
      inserts: [[], [{ id: "evidence-effect-1" }], []],
      updates: [[after.snapshot], [after.run]],
    });
    return await expect(
      repository.finalizeEffect(
        finalizationInput(before, "completed", {
          append,
          approval,
        })
      )
    ).resolves.toEqual({ status: "applied", projection: after });
  });

  const conflictingApprovalInsertCases: readonly ScriptedQueryCase[] = [
    { rows: [] },
    {
      rows: [{ id: "approval-finalized", machineId: "other-machine" }],
    },
    {
      rows: [
        {
          id: "approval-finalized",
          machineId: "darkfactory-pilot",
          machineVersion: 2,
        },
      ],
    },
    {
      rows: [
        {
          id: "approval-finalized",
          machineId: "darkfactory-pilot",
          machineVersion: 1,
          eventVersion: 2,
        },
      ],
    },
    {
      rows: [
        {
          id: "approval-finalized",
          machineId: "darkfactory-pilot",
          machineVersion: 1,
          eventVersion: 1,
          snapshotSequence: 3,
        },
      ],
    },
    {
      rows: [
        {
          id: "approval-finalized",
          machineId: "darkfactory-pilot",
          machineVersion: 1,
          eventVersion: 1,
          snapshotSequence: 2,
          journalHeadHash: "5".repeat(64),
        },
      ],
    },
    {
      rows: [
        {
          id: "approval-finalized",
          machineId: "darkfactory-pilot",
          machineVersion: 1,
          eventVersion: 1,
          snapshotSequence: 2,
          journalHeadHash: projectionFixture([EVENT, SECOND_EVENT]).run
            .headHash,
          effectHash: "5".repeat(64),
        },
      ],
    },
    {
      rows: [
        {
          id: "approval-finalized",
          machineId: "darkfactory-pilot",
          machineVersion: 1,
          eventVersion: 1,
          snapshotSequence: 2,
          journalHeadHash: projectionFixture([EVENT, SECOND_EVENT]).run
            .headHash,
          effectHash: "4".repeat(64),
          effectScope: "other-scope",
        },
      ],
    },
  ];
  it.each(conflictingApprovalInsertCases)(
    "rejects a conflicting approval insert %#",
    async ({ rows: approvalRows }) => {
      const before = projectionFixture();
      const effectHash = "4".repeat(64);
      const effectScope = "packages/db";
      const baseAppend = appendInput(before);
      const append = {
        ...baseAppend,
        snapshot: {
          ...baseAppend.snapshot,
          state: "planning" as const,
          effectHash,
          effectScope,
        },
      };
      const after = projectionFixture([EVENT, SECOND_EVENT], {
        run: { state: "planning" },
        snapshot: { state: "planning", effectHash, effectScope },
      });
      const approval = {
        id: "approval-finalized",
        runId: "run-1",
        ownerId: "owner-1",
        machineId: "darkfactory-pilot" as const,
        machineVersion: 1 as const,
        eventVersion: 1 as const,
        snapshotSequence: 2,
        journalHeadHash: after.run.headHash,
        effectHash,
        effectScope,
      };
      const { fake, repository } = repositoryFor({
        executes: [[], [{ id: "effect-1" }]],
        selects: [[before.run], [], ...projectionSelects(after), approvalRows],
        inserts: [[], [{ id: "evidence-effect-1" }], []],
        updates: [[after.snapshot], [after.run]],
      });
      await expect(
        repository.finalizeEffect(
          finalizationInput(before, "completed", {
            append,
            approval,
          })
        )
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
      return expect(fake.lifecycle.rollbacks).toBe(1);
    }
  );

  it("acknowledges an exact finalization replay with its durable approval", async () => {
    const before = projectionFixture();
    const effectHash = "4".repeat(64);
    const effectScope = "packages/db";
    const baseAppend = appendInput(before);
    const append = {
      ...baseAppend,
      snapshot: {
        ...baseAppend.snapshot,
        state: "planning" as const,
        effectHash,
        effectScope,
      },
    };
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning", effectHash, effectScope },
    });
    const approval = {
      id: "approval-finalized",
      runId: "run-1",
      ownerId: "owner-1",
      machineId: "darkfactory-pilot" as const,
      machineVersion: 1 as const,
      eventVersion: 1 as const,
      snapshotSequence: 2,
      journalHeadHash: after.run.headHash,
      effectHash,
      effectScope,
    };
    const input = finalizationInput(before, "completed", { append, approval });
    const seed = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [
        [],
        [{ id: "evidence-effect-1" }],
        [{ id: "approval-finalized" }],
      ],
      updates: [[after.snapshot], [after.run]],
    });
    await seed.repository.finalizeEffect(input);
    const journalRequestHash = (
      methodValues(seed.fake, "insert")[0] as Record<string, unknown>
    )["requestHash"];
    const evidenceRequestHash = (
      methodValues(seed.fake, "insert")[1] as Record<string, unknown>
    )["requestHash"];
    const durable = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning", effectHash, effectScope },
      journal: [
        after.journal[0]!,
        { ...after.journal[1]!, requestHash: journalRequestHash },
      ],
    });
    const replay = repositoryFor({
      executes: [[], []],
      selects: [
        [durable.run],
        [{ id: "effect-1" }],
        ...projectionSelects(durable),
        [
          {
            id: "evidence-effect-1",
            requestHash: evidenceRequestHash,
          },
        ],
        [approval],
      ],
    });
    return await expect(
      replay.repository.finalizeEffect(input)
    ).resolves.toEqual({
      status: "already-applied",
      projection: durable,
    });
  });

  it("rejects every conflicting approval on a durable finalization replay", async () => {
    const before = projectionFixture();
    const effectHash = "4".repeat(64);
    const effectScope = "packages/db";
    const baseAppend = appendInput(before);
    const append = {
      ...baseAppend,
      snapshot: {
        ...baseAppend.snapshot,
        state: "planning" as const,
        effectHash,
        effectScope,
      },
    };
    const after = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning", effectHash, effectScope },
    });
    const approval = {
      id: "approval-finalized",
      runId: "run-1",
      ownerId: "owner-1",
      machineId: "darkfactory-pilot" as const,
      machineVersion: 1 as const,
      eventVersion: 1 as const,
      snapshotSequence: 2,
      journalHeadHash: after.run.headHash,
      effectHash,
      effectScope,
    };
    const input = finalizationInput(before, "completed", { append, approval });
    const seed = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [
        [],
        [{ id: "evidence-effect-1" }],
        [{ id: "approval-finalized" }],
      ],
      updates: [[after.snapshot], [after.run]],
    });
    await seed.repository.finalizeEffect(input);
    const journalRequestHash = (
      methodValues(seed.fake, "insert")[0] as Record<string, unknown>
    )["requestHash"];
    const evidenceRequestHash = (
      methodValues(seed.fake, "insert")[1] as Record<string, unknown>
    )["requestHash"];
    const durable = projectionFixture([EVENT, SECOND_EVENT], {
      run: { state: "planning" },
      snapshot: { state: "planning", effectHash, effectScope },
      journal: [
        after.journal[0]!,
        { ...after.journal[1]!, requestHash: journalRequestHash },
      ],
    });
    const conflicts = [
      null,
      { ...approval, machineId: "other-machine" },
      { ...approval, machineVersion: 2 },
      { ...approval, eventVersion: 2 },
      { ...approval, snapshotSequence: 3 },
      { ...approval, journalHeadHash: "5".repeat(64) },
      { ...approval, effectHash: "5".repeat(64) },
      { ...approval, effectScope: "other-scope" },
    ];
    for (const conflict of conflicts) {
      const replay = repositoryFor({
        executes: [[], []],
        selects: [
          [durable.run],
          [{ id: "effect-1" }],
          ...projectionSelects(durable),
          [
            {
              id: "evidence-effect-1",
              requestHash: evidenceRequestHash,
            },
          ],
          conflict === null ? [] : [conflict],
        ],
      });
      await expect(
        replay.repository.finalizeEffect(input)
      ).rejects.toBeInstanceOf(WorkflowConcurrencyError);
    }
  });

  it("maps an exact duplicate append after lease finalization to already-applied", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const seed = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[], [{ id: "evidence-effect-1" }]],
      updates: [[after.snapshot], [after.run]],
    });
    const input = finalizationInput(before);
    await seed.repository.finalizeEffect(input);
    const journalRequestHash = (
      methodValues(seed.fake, "insert")[0] as Record<string, unknown>
    )["requestHash"];
    const existing = {
      ...after.journal[1]!,
      requestHash: journalRequestHash,
    };
    const duplicate = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[after.run], [existing], ...projectionSelects(after)],
      inserts: [[{ id: "evidence-effect-1" }]],
    });
    return await expect(
      duplicate.repository.finalizeEffect(input)
    ).resolves.toEqual({
      status: "already-applied",
      projection: after,
    });
  });

  return it.each([undefined, null])(
    "normalizes an absent approval decision reason %#",
    async (reason) => {
      const before = projectionFixture();
      const base = decisionInput(before);
      const { repository } = repositoryFor({
        executes: [[]],
        selects: [[]],
      });
      return await expect(
        repository.decideApprovalAndAppend({
          ...base,
          approval: {
            ...base.approval,
            ...(reason === undefined ? {} : { reason }),
          },
        })
      ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
    }
  );
});

describe("workflow run capacity admission", () => {
  const admissionRows = (
    ownerCount: number,
    globalCount: number,
    submissionCount = 0,
    retryAfterSeconds: number | null = null
  ) => [
    {
      submission_count: String(submissionCount),
      retry_after_seconds:
        retryAfterSeconds === null ? null : String(retryAfterSeconds),
      owner_count: String(ownerCount),
      global_count: String(globalCount),
    },
  ];

  const admittedRepository = (
    projection: WorkflowProjection = projectionFixture(),
    ownerCount = 0,
    globalCount = 0,
    submissionCount = 0
  ) =>
    repositoryFor({
      executes: [
        [],
        [],
        [],
        admissionRows(ownerCount, globalCount, submissionCount),
      ],
      selects: projectionSelects(projection),
      inserts: [[], [], []],
    });

  it("exports conservative durable submission admission bounds", () => {
    expect(WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS).toBe(60 * 60);
    return expect(MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER).toBe(20);
  });

  it("admits a new run immediately below every conservative cap", async () => {
    const projection = projectionFixture();
    const { fake, repository } = admittedRepository(
      projection,
      MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER - 1,
      MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL - 1,
      MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER - 1
    );

    await expect(
      repository.createRun(createInput(projection))
    ).resolves.toEqual(projection);
    expect(methodValues(fake, "insert")).toHaveLength(3);
    return expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
  });

  it.each([
    MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER,
    MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER + 1,
  ])(
    "rejects owner submission count %s without writes or count disclosure",
    async (submissionCount) => {
      const { fake, repository } = repositoryFor({
        executes: [[], [], [], admissionRows(0, 0, submissionCount, 120)],
      });

      const failure = await repository
        .createRun(createInput())
        .catch((error: unknown) => error);
      expect(failure).toEqual(new WorkflowRunSubmissionRateError(120));
      expect(failure).toMatchObject({ retryAfterSeconds: 120 });
      expect(String(failure)).not.toMatch(
        new RegExp(String(MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER))
      );
      expect(methodValues(fake, "insert")).toHaveLength(0);
      return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
    }
  );

  it("uses database time and owner-created index predicates across terminal states", async () => {
    const projection = projectionFixture();
    const { fake, repository } = admittedRepository(
      projection,
      0,
      37,
      MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER - 1
    );

    await repository.createRun(createInput(projection));
    const admission = new PgDialect().sqlToQuery(fake.executed[3] as SQL);
    const statement = admission.sql.toLowerCase();
    expect(statement).toContain("created_at");
    expect(statement).toContain("now()");
    expect(statement).toContain("make_interval");
    expect(statement).toContain("not in ('completed', 'cancelled')");
    expect(admission.params).toContain(projection.run.ownerId);
    return expect(admission.params).toContain(
      WORKFLOW_RUN_SUBMISSION_WINDOW_SECONDS
    );
  });

  it("releases old-window submissions according to the database count", async () => {
    const projection = projectionFixture();
    const { repository } = admittedRepository(
      projection,
      0,
      0,
      MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER - 1
    );

    return await expect(
      repository.createRun(createInput(projection))
    ).resolves.toEqual(projection);
  });

  it.each(["completed", "cancelled"] as const)(
    "counts terminal churn and rejects a new %s run at the submission cap",
    async (state) => {
      const projection = projectionFixture([EVENT], {
        run: { state },
        snapshot: { state },
      });
      const { fake, repository } = repositoryFor({
        executes: [
          [],
          [],
          [],
          admissionRows(0, 0, MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER, 90),
        ],
      });

      await expect(
        repository.createRun(createInput(projection))
      ).rejects.toEqual(new WorkflowRunSubmissionRateError(90));
      return expect(methodValues(fake, "insert")).toHaveLength(0);
    }
  );

  it("rejects at the per-owner active cap without writing or exposing counts", async () => {
    const { fake, repository } = repositoryFor({
      executes: [
        [],
        [],
        [],
        admissionRows(MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER, 37),
      ],
    });

    const failure = await repository
      .createRun(createInput())
      .catch((error: unknown) => error);
    expect(failure).toEqual(new WorkflowRunCapacityError());
    expect(String(failure)).not.toContain(
      String(MAX_ACTIVE_WORKFLOW_RUNS_PER_OWNER)
    );
    expect(methodValues(fake, "insert")).toHaveLength(0);
    return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
  });

  it("rejects at the global active cap even when the owner has room", async () => {
    const { fake, repository } = repositoryFor({
      executes: [[], [], [], admissionRows(0, MAX_ACTIVE_WORKFLOW_RUNS_GLOBAL)],
    });

    await expect(repository.createRun(createInput())).rejects.toEqual(
      new WorkflowRunCapacityError()
    );
    return expect(methodValues(fake, "insert")).toHaveLength(0);
  });

  it("detects an owned replay before evaluating any admission cap", async () => {
    const projection = projectionFixture();
    const { fake, repository } = repositoryFor({
      executes: [[], [], [{ owner_id: projection.run.ownerId }]],
    });

    await expect(repository.createRun(createInput(projection))).rejects.toEqual(
      new WorkflowConcurrencyError()
    );
    expect(fake.executed).toHaveLength(3);
    return expect(methodValues(fake, "insert")).toHaveLength(0);
  });

  it("preserves active filtering independently of durable submissions", async () => {
    const projection = projectionFixture();
    const { fake, repository } = admittedRepository(projection);

    await repository.createRun(createInput(projection));
    const admission = new PgDialect().sqlToQuery(fake.executed[3] as SQL);
    return expect(admission.sql.toLowerCase()).toContain(
      "not in ('completed', 'cancelled')"
    );
  });

  it("isolates durable counts by the submitting owner", async () => {
    const ownerOneProjection = projectionFixture();
    const ownerTwoProjection = projectionFixture([EVENT], {
      run: { id: "run-2", ownerId: "owner-2" },
      snapshot: { runId: "run-2" },
      journal: [{ ...projectionFixture().journal[0]!, runId: "run-2" }],
    });
    const ownerOne = admittedRepository(ownerOneProjection);
    const ownerTwo = admittedRepository(ownerTwoProjection);

    await ownerOne.repository.createRun(createInput(ownerOneProjection));
    await ownerTwo.repository.createRun(createInput(ownerTwoProjection));
    const dialect = new PgDialect();
    const ownerOneAdmission = dialect.sqlToQuery(
      ownerOne.fake.executed[3] as SQL
    );
    const ownerTwoAdmission = dialect.sqlToQuery(
      ownerTwo.fake.executed[3] as SQL
    );
    expect(ownerOneAdmission.sql).toBe(ownerTwoAdmission.sql);
    expect(ownerOneAdmission.params).toContain("owner-1");
    expect(ownerOneAdmission.params).not.toContain("owner-2");
    expect(ownerTwoAdmission.params).toContain("owner-2");
    return expect(ownerTwoAdmission.params).not.toContain("owner-1");
  });

  return it("serializes concurrent distinct keys with global then deterministic owner locks", async () => {
    const first = admittedRepository(projectionFixture());
    const secondProjection = projectionFixture([EVENT], {
      run: { id: "run-2" },
      snapshot: { runId: "run-2" },
      journal: [{ ...projectionFixture().journal[0]!, runId: "run-2" }],
    });
    const second = admittedRepository(secondProjection);

    await Promise.all([
      first.repository.createRun(createInput()),
      second.repository.createRun(createInput(secondProjection)),
    ]);
    const dialect = new PgDialect();
    const firstGlobal = dialect.sqlToQuery(first.fake.executed[0] as SQL);
    const secondGlobal = dialect.sqlToQuery(second.fake.executed[0] as SQL);
    const ownerLock = dialect.sqlToQuery(first.fake.executed[1] as SQL);
    expect(firstGlobal.sql).toBe(secondGlobal.sql);
    expect(firstGlobal.sql.toLowerCase()).toContain("pg_advisory_xact_lock");
    expect(ownerLock.sql.toLowerCase()).toContain("hashtext");
    return expect(ownerLock.params).toContain("owner-1");
  });
});

describe("workflow bounded owner-scoped read paths", () => {
  const evidenceAt = (sequence: number) => ({
    id: `evidence-${String(sequence).padStart(4, "0")}`,
    runId: "run-1",
    kind: "plan",
    requestHash: "a".repeat(64),
    summary: `Evidence ${sequence}`,
    data: { sequence },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)),
  });

  const messageAt = (sequence: number) => ({
    id: `message-${String(sequence).padStart(4, "0")}`,
    runId: "run-1",
    idempotencyKey: `message-${sequence}`,
    requestHash: "b".repeat(64),
    authorId: null,
    content: `Message ${sequence}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)),
  });

  const projectionWithId = (id: string, ownerId = "owner-1") => {
    const base = projectionFixture();
    return projectionFixture([EVENT], {
      run: { id, ownerId },
      snapshot: {
        runId: id,
        context: { ...base.snapshot.context, runId: id, ownerId },
      },
      journal: base.journal.map((entry) => ({ ...entry, runId: id })),
    });
  };

  it("keeps evidence newest-first and keyset-pages more than 500 rows without gaps", async () => {
    const all = Array.from({ length: 501 }, (_, index) =>
      evidenceAt(501 - index)
    );
    const { fake, repository } = repositoryFor({
      selects: [
        all.slice(0, 101).map((evidence) => ({ evidence })),
        all.slice(100, 201).map((evidence) => ({ evidence })),
      ],
    });

    const first = await repository.listEvidenceByOwner("run-1", "owner-1", {
      limit: 100,
    });
    const second = await repository.listEvidenceByOwner("run-1", "owner-1", {
      limit: 100,
      cursor: first.nextCursor!,
    });

    expect(first.items).toHaveLength(100);
    expect(first.items[0]!.id).toBe("evidence-0501");
    expect(first.items.at(-1)!.id).toBe("evidence-0402");
    expect(first.nextCursor).not.toBeNull();
    expect(second.items[0]!.id).toBe("evidence-0401");
    expect(second.items.at(-1)!.id).toBe("evidence-0302");
    expect(
      new Set([...first.items, ...second.items].map(({ id }) => id)).size
    ).toBe(200);
    for (const query of fake.queries) {
      expect(
        query.methods.find(({ name }) => name === "limit")?.arguments
      ).toEqual([101]);
      expect(
        query.methods.find(({ name }) => name === "orderBy")?.arguments
      ).toHaveLength(2);
    }
    const secondWhere = fake.queries[1]!.methods.find(
      ({ name }) => name === "where"
    )!;
    const compiled = new PgDialect().sqlToQuery(
      secondWhere.arguments[0] as SQL
    );
    expect(compiled.params).toContain("evidence-0402");
    return expect(compiled.params).toContain(
      first.items.at(-1)!.createdAt.toISOString()
    );
  });

  it("returns exactly the requested message limit with explicit continuation", async () => {
    const rows = [messageAt(4), messageAt(3), messageAt(2), messageAt(1)];
    const { fake, repository } = repositoryFor({
      selects: [rows.map((message) => ({ message }))],
    });

    const page = await repository.listMessagesByOwner("run-1", "owner-1", {
      limit: 3,
    });

    expect(page.items.map(({ id }) => id)).toEqual([
      "message-0004",
      "message-0003",
      "message-0002",
    ]);
    expect(page.nextCursor).not.toBeNull();
    return expect(
      fake.queries[0]!.methods.find(({ name }) => name === "limit")?.arguments
    ).toEqual([4]);
  });

  it("returns an empty bounded page for the wrong owner", async () => {
    const { fake, repository } = repositoryFor({ selects: [[]] });

    await expect(
      repository.listEvidenceByOwner("run-1", "owner-2", { limit: 10 })
    ).resolves.toEqual({ items: [], nextCursor: null });
    return expect(
      fake.queries[0]!.methods.find(({ name }) => name === "innerJoin")
    ).toBeDefined();
  });

  it.each([
    ["listEvidenceByOwner", { limit: 0 }],
    ["listEvidenceByOwner", { limit: 101 }],
    ["listMessagesByOwner", { limit: 1.5 }],
  ] as const)("rejects invalid bounded %s options", async (method, options) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository[method]("run-1", "owner-1", options)
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.queries).toHaveLength(0);
  });

  it("rejects a record cursor for a different resource or run before querying", async () => {
    const rows = [evidenceAt(2), evidenceAt(1)];
    const { fake, repository } = repositoryFor({
      selects: [rows.map((evidence) => ({ evidence }))],
    });
    const page = await repository.listEvidenceByOwner("run-1", "owner-1", {
      limit: 1,
    });

    await expect(
      repository.listMessagesByOwner("run-1", "owner-1", {
        cursor: page.nextCursor!,
      })
    ).rejects.toThrow("does not match the requested messages");
    await expect(
      repository.listEvidenceByOwner("run-2", "owner-1", {
        cursor: page.nextCursor!,
      })
    ).rejects.toThrow("does not match the requested evidence");
    return expect(fake.queries).toHaveLength(1);
  });

  it("bulk-loads owned projections in input order in one repeatable-read transaction", async () => {
    const third = projectionWithId("run-3");
    const first = projectionWithId("run-1");
    const { fake, repository } = repositoryFor({
      selects: [
        [first.run, third.run],
        [third.snapshot, first.snapshot],
        [...third.journal, ...first.journal],
      ],
    });

    const projections = await repository.listProjectionsByOwner("owner-1", [
      "run-3",
      "run-missing",
      "run-1",
    ]);

    expect(projections.map(({ run }) => run.id)).toEqual(["run-3", "run-1"]);
    expect(fake.transactionOptions).toEqual([
      {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      },
    ]);
    expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
    return expect(fake.queries).toHaveLength(3);
  });

  it("handles empty, missing, and wrong-owner bulk projection reads", async () => {
    const empty = repositoryFor();
    await expect(
      empty.repository.listProjectionsByOwner("owner-1", [])
    ).resolves.toEqual([]);
    expect(empty.fake.transactionOptions).toHaveLength(0);

    for (const ownerId of ["owner-1", "owner-2"]) {
      const { fake, repository } = repositoryFor({ selects: [[]] });
      await expect(
        repository.listProjectionsByOwner(ownerId, ["run-missing"])
      ).resolves.toEqual([]);
      expect(fake.transactionOptions).toHaveLength(1);
      expect(fake.queries).toHaveLength(1);
    }
  });

  it("preserves projection integrity validation in the bulk path", async () => {
    const projection = projectionWithId("run-1");
    const { fake, repository } = repositoryFor({
      selects: [[projection.run], [], [...projection.journal]],
    });

    await expect(
      repository.listProjectionsByOwner("owner-1", ["run-1"])
    ).rejects.toThrow("snapshot is missing");
    expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });

    const missingJournal = repositoryFor({
      selects: [[projection.run], [projection.snapshot], []],
    });
    return await expect(
      missingJournal.repository.listProjectionsByOwner("owner-1", ["run-1"])
    ).rejects.toThrow("journal length does not match run head");
  });

  return it("bounds bulk projection identifiers before opening a transaction", async () => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.listProjectionsByOwner(
        "owner-1",
        Array.from({ length: 101 }, (_, index) => `run-${index}`)
      )
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.transactionOptions).toHaveLength(0);
  });
});

describe("workflow record cursor edge coverage", () => {
  const validRecordCursor = {
    v: 1,
    kind: "evidence",
    runId: "run-1",
    id: "evidence-1",
    createdAt: "2026-07-29T12:00:00.000Z",
  };

  it.each([
    "",
    "A",
    "_w",
    "not-base64!",
    Buffer.from("not-json").toString("base64url"),
    "x".repeat(257),
    cursorFor(null),
    cursorFor([]),
    cursorFor("cursor"),
    cursorFor({ ...validRecordCursor, extra: true }),
    cursorFor({ ...validRecordCursor, v: 2 }),
    cursorFor({ ...validRecordCursor, kind: "run" }),
    cursorFor({ ...validRecordCursor, runId: 1 }),
    cursorFor({ ...validRecordCursor, runId: " " }),
    cursorFor({ ...validRecordCursor, id: 1 }),
    cursorFor({ ...validRecordCursor, id: " " }),
    cursorFor({ ...validRecordCursor, createdAt: 1 }),
    cursorFor({ ...validRecordCursor, createdAt: "not-a-date" }),
    cursorFor({ ...validRecordCursor, createdAt: "2026-07-29T12:00:00Z" }),
  ])("rejects malformed workflow record cursor %#", async (cursor) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.listEvidenceByOwner("run-1", "owner-1", { cursor })
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.queries).toHaveLength(0);
  });

  it("rejects a continuation cursor that cannot remain bounded", async () => {
    const createdAt = new Date("2026-07-29T12:00:00.000Z");
    const rows = [
      {
        evidence: {
          id: "x".repeat(300),
          runId: "run-1",
          kind: "plan",
          requestHash: "a".repeat(64),
          summary: "first",
          data: {},
          createdAt,
        },
      },
      {
        evidence: {
          id: "evidence-2",
          runId: "run-1",
          kind: "plan",
          requestHash: "b".repeat(64),
          summary: "second",
          data: {},
          createdAt,
        },
      },
    ];
    const { fake, repository } = repositoryFor({ selects: [rows] });
    await expect(
      repository.listEvidenceByOwner("run-1", "owner-1", { limit: 1 })
    ).rejects.toThrow("workflow record cursor is too long");
    return expect(fake.queries).toHaveLength(1);
  });

  it("returns an exact default evidence page without continuation", async () => {
    const evidence = {
      id: "evidence-1",
      runId: "run-1",
      kind: "plan",
      requestHash: "a".repeat(64),
      summary: "evidence",
      data: {},
      createdAt: new Date("2026-07-29T12:00:00.000Z"),
    };
    const { fake, repository } = repositoryFor({
      selects: [[{ evidence }]],
    });
    await expect(
      repository.listEvidenceByOwner("run-1", "owner-1")
    ).resolves.toEqual({ items: [evidence], nextCursor: null });
    return expect(
      fake.queries[0]!.methods.find(({ name }) => name === "limit")?.arguments
    ).toEqual([101]);
  });

  return it("keyset-pages messages with a matching message cursor", async () => {
    const message = (id: string, createdAt: string) => ({
      id,
      runId: "run-1",
      idempotencyKey: id,
      requestHash: "b".repeat(64),
      authorId: null,
      content: id,
      createdAt: new Date(createdAt),
    });
    const newest = message("message-2", "2026-07-29T12:02:00.000Z");
    const oldest = message("message-1", "2026-07-29T12:01:00.000Z");
    const { fake, repository } = repositoryFor({
      selects: [
        [{ message: newest }, { message: oldest }],
        [{ message: oldest }],
      ],
    });
    const first = await repository.listMessagesByOwner("run-1", "owner-1", {
      limit: 1,
    });
    const second = await repository.listMessagesByOwner("run-1", "owner-1", {
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(first.items).toEqual([newest]);
    expect(second).toEqual({ items: [oldest], nextCursor: null });
    const where = fake.queries[1]!.methods.find(({ name }) => name === "where")!
      .arguments[0] as SQL;
    expect(new PgDialect().sqlToQuery(where).params).toContain("message-2");

    const mismatch = repositoryFor();
    await expect(
      mismatch.repository.listMessagesByOwner("other-run", "owner-1", {
        cursor: first.nextCursor!,
      })
    ).rejects.toThrow("does not match the requested messages");
    return expect(mismatch.fake.queries).toHaveLength(0);
  });
});

describe("workflow bulk projection edge coverage", () => {
  it.each([
    ["", ["run-1"]],
    ["owner-1", [" "]],
  ])("rejects invalid bulk ownership input %#", async (ownerId, runIds) => {
    const { fake, repository } = repositoryFor();
    await expect(
      repository.listProjectionsByOwner(ownerId, runIds)
    ).rejects.toBeInstanceOf(WorkflowPersistenceInputError);
    return expect(fake.transactionOptions).toHaveLength(0);
  });

  return it("preserves duplicate input order and groups multi-entry journals", async () => {
    const projection = projectionFixture([EVENT, SECOND_EVENT]);
    const { fake, repository } = repositoryFor({
      selects: [
        [projection.run],
        [projection.snapshot],
        [...projection.journal],
      ],
    });
    const projections = await repository.listProjectionsByOwner("owner-1", [
      "run-1",
      "run-1",
    ]);
    expect(projections).toHaveLength(2);
    expect(projections.map(({ run }) => run.id)).toEqual(["run-1", "run-1"]);
    expect(projections[0]!.journal).toHaveLength(2);
    return expect(fake.lifecycle).toEqual({ commits: 1, rollbacks: 0 });
  });
});

describe("workflow capacity integrity edge coverage", () => {
  const validAdmission = (overrides: Record<string, unknown> = {}) => ({
    submission_count: "0",
    retry_after_seconds: null,
    owner_count: "0",
    global_count: "0",
    ...overrides,
  });

  it.each(["completed", "cancelled"] as const)(
    "admits a terminal %s run below the durable rate without enforcing active capacity",
    async (state) => {
      const projection = projectionFixture([EVENT], {
        run: { state },
        snapshot: { state },
      });
      const { fake, repository } = repositoryFor({
        executes: [
          [],
          [],
          [],
          [
            validAdmission({
              owner_count: "invalid",
              global_count: "invalid",
            }),
          ],
        ],
        inserts: [[], [], []],
        selects: projectionSelects(projection),
      });
      await expect(
        repository.createRun(createInput(projection))
      ).resolves.toEqual(projection);
      expect(fake.executed).toHaveLength(4);
      return expect(methodValues(fake, "insert")).toHaveLength(3);
    }
  );

  it("fails closed when the admission query returns no row", async () => {
    const { fake, repository } = repositoryFor({
      executes: [[], [], [], []],
    });
    await expect(repository.createRun(createInput())).rejects.toThrow(
      "workflow run admission query returned no result"
    );
    return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
  });

  it.each([
    undefined,
    null,
    "",
    " ",
    "1.5",
    "-1",
    String(Number.MAX_SAFE_INTEGER + 1),
  ])(
    "fails closed for malformed submission count %#",
    async (submissionCount) => {
      const { fake, repository } = repositoryFor({
        executes: [
          [],
          [],
          [],
          [validAdmission({ submission_count: submissionCount })],
        ],
      });
      await expect(repository.createRun(createInput())).rejects.toThrow(
        "invalid submission count"
      );
      expect(methodValues(fake, "insert")).toHaveLength(0);
      return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
    }
  );

  it.each([undefined, null, "0", "invalid"])(
    "fails closed for malformed retry guidance %# at the durable cap",
    async (retryAfterSeconds) => {
      const { fake, repository } = repositoryFor({
        executes: [
          [],
          [],
          [],
          [
            validAdmission({
              submission_count: String(MAX_WORKFLOW_RUN_SUBMISSIONS_PER_OWNER),
              retry_after_seconds: retryAfterSeconds,
            }),
          ],
        ],
      });
      await expect(repository.createRun(createInput())).rejects.toThrow(
        "invalid retry guidance"
      );
      expect(methodValues(fake, "insert")).toHaveLength(0);
      return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
    }
  );

  return it.each([
    { owner_count: "invalid" },
    { owner_count: "-1" },
    { global_count: "invalid" },
    { global_count: "-1" },
    { owner_count: String(Number.MAX_SAFE_INTEGER + 1) },
  ])("fails closed for invalid active capacity counts %#", async (capacity) => {
    const { fake, repository } = repositoryFor({
      executes: [[], [], [], [validAdmission(capacity)]],
    });
    await expect(repository.createRun(createInput())).rejects.toThrow(
      "workflow run capacity query returned invalid counts"
    );
    return expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 1 });
  });
});

describe("workflow finalization evidence integrity", () => {
  const evidenceEnvelope = (bytes: number) => {
    const shell = canonicalWorkflowJson({ artifact: "" });
    return { artifact: "x".repeat(bytes - Buffer.byteLength(shell)) };
  };

  it("rejects digest-covered unsafe evidence without sanitizing or writing", async () => {
    const before = projectionFixture();
    const unsafeData = { password: "digest-covered-secret" };
    const base = finalizationInput(before);
    const { fake, repository } = repositoryFor();
    await expect(
      repository.finalizeEffect({
        ...base,
        evidence: { ...base.evidence, data: unsafeData },
      })
    ).rejects.toThrow("contains sensitive or unsafe persistence data");
    expect(unsafeData).toEqual({ password: "digest-covered-secret" });
    expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 0 });
    expect(fake.executed).toHaveLength(0);
    return expect(methodValues(fake, "insert")).toHaveLength(0);
  });

  it("persists an exact 48 KiB safe evidence envelope unchanged", async () => {
    const before = projectionFixture();
    const after = projectionFixture([EVENT, SECOND_EVENT]);
    const data = evidenceEnvelope(48 * 1024);
    expect(Buffer.byteLength(canonicalWorkflowJson(data))).toBe(48 * 1024);
    const base = finalizationInput(before);
    const { fake, repository } = repositoryFor({
      executes: [[], [{ id: "effect-1" }]],
      selects: [[before.run], [], ...projectionSelects(after)],
      inserts: [[], [{ id: "evidence-effect-1" }]],
      updates: [[after.snapshot], [after.run]],
    });
    await expect(
      repository.finalizeEffect({
        ...base,
        evidence: { ...base.evidence, data },
      })
    ).resolves.toEqual({ status: "applied", projection: after });
    const persisted = methodValues(fake, "insert")[1] as Record<
      string,
      unknown
    >;
    expect(persisted["data"]).toEqual(data);
    return expect(
      Buffer.byteLength(canonicalWorkflowJson(persisted["data"]))
    ).toBe(48 * 1024);
  });

  return it("rejects a 48 KiB plus one evidence envelope before opening a transaction", async () => {
    const before = projectionFixture();
    const data = evidenceEnvelope(48 * 1024 + 1);
    expect(Buffer.byteLength(canonicalWorkflowJson(data))).toBe(48 * 1024 + 1);
    const base = finalizationInput(before);
    const { fake, repository } = repositoryFor();
    await expect(
      repository.finalizeEffect({
        ...base,
        evidence: { ...base.evidence, data },
      })
    ).rejects.toThrow("evidence.data exceeds its storage limit");
    expect(fake.lifecycle).toEqual({ commits: 0, rollbacks: 0 });
    return expect(fake.executed).toHaveLength(0);
  });
});
