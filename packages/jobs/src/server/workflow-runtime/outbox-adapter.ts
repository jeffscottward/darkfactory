// What: Outbox port adapter bridging durable workflow repository rows to the workflow worker.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts.
import {
  canonicalJsonV1,
  MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1,
} from "../../workflow/index.ts";
import type { WorkflowCompletionMetadata } from "./types.ts";
import type { OutboxEvent } from "@darkfactory/db/schema";
import {
  parseWorkflowEffectScopeV1,
  type WorkflowEffectScopeV1,
} from "../../workflow/index.ts";
import {
  type ClaimedWorkflowEffect,
  WORKFLOW_EFFECT_HANDLER_V1,
  WORKFLOW_EFFECT_HANDLER_V2,
  type WorkflowEffectHandler,
  type WorkflowOutboxPort,
} from "../workflow-worker/workflow-worker.ts";
import {
  BASE_RETRY_MILLISECONDS,
  MAX_EFFECT_ATTEMPTS,
  type WorkflowRepositoryOutboxAdapterOptions,
} from "./types.ts";

const isRecord = (
  value: unknown
): value is Readonly<Record<string, unknown>> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
    throw new TypeError(`Invalid workflow effect ${field}`);
  }
  return value;
};

const requiredTaskTitle = (value: unknown): string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    new TextEncoder().encode(value).byteLength > 1024 ||
    /[\u0000-\u001F\u007F]/u.test(value)
  ) {
    throw new TypeError("Invalid workflow effect task title");
  }
  return value;
};

const workflowExecutionMetadataFor = (
  task: Readonly<Record<string, unknown>>
): Readonly<{
  executionMode?: "pilot" | "wayfinder";
  humanRequest?: string;
}> => {
  const executionMode = task["executionMode"];
  const humanRequest = task["humanRequest"];
  if (executionMode === undefined && humanRequest === undefined) {
    return Object.freeze({});
  }
  if (executionMode === "pilot" && humanRequest === undefined) {
    return Object.freeze({ executionMode });
  }
  if (
    executionMode === "wayfinder" &&
    typeof humanRequest === "string" &&
    humanRequest.length > 0 &&
    humanRequest.trim() === humanRequest &&
    new TextEncoder().encode(humanRequest).byteLength <=
      MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1 &&
    !/[\u0000-\u001F\u007F]/u.test(humanRequest)
  ) {
    return Object.freeze({ executionMode, humanRequest });
  }
  throw new TypeError("Invalid workflow effect execution metadata");
};

const workflowPlanClarificationFor = (
  task: Readonly<Record<string, unknown>>
): Readonly<{ planClarification?: string }> => {
  const planClarification = task["planClarification"];
  if (planClarification === undefined) return Object.freeze({});
  if (
    typeof planClarification !== "string" ||
    planClarification.length === 0 ||
    planClarification.trim() !== planClarification ||
    new TextEncoder().encode(planClarification).byteLength >
      MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1 ||
    /[\u0000-\u001F\u007F]/u.test(planClarification)
  ) {
    throw new TypeError("Invalid workflow plan clarification");
  }
  return Object.freeze({ planClarification });
};

const requiredInteger = (value: unknown, field: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`Invalid workflow effect ${field}`);
  }
  return value as number;
};

const parseScope = (value: unknown): WorkflowEffectScopeV1 => {
  return parseWorkflowEffectScopeV1(value);
};

const parseClaim = (
  row: OutboxEvent,
  expectedHandler: WorkflowEffectHandler
): Readonly<{
  claim: ClaimedWorkflowEffect;
  metadata: WorkflowCompletionMetadata;
}> => {
  if (
    (expectedHandler !== WORKFLOW_EFFECT_HANDLER_V1 &&
      expectedHandler !== WORKFLOW_EFFECT_HANDLER_V2) ||
    row.handler !== expectedHandler ||
    row.aggregateType !== "workflow_run" ||
    row.idempotencyKey === null ||
    row.leaseOwner === null ||
    row.fence <= 0 ||
    !isRecord(row.payload)
  ) {
    throw new TypeError("Invalid claimed workflow effect");
  }
  const payload = row.payload;
  const task = payload["task"];
  if (!isRecord(task))
    throw new TypeError("Invalid workflow effect task metadata");
  const effectKind = requiredString(payload["effectKind"], "kind");
  if (
    effectKind !== "plan" &&
    effectKind !== "implement" &&
    effectKind !== "verify"
  ) {
    throw new TypeError("Invalid workflow effect kind");
  }
  const effectScope = parseScope(payload["effectScope"]);
  const ownerId = requiredString(payload["ownerId"], "ownerId");
  const effectId = requiredString(payload["effectId"], "effectId");
  const executionMetadata = workflowExecutionMetadataFor(task);
  const planClarification = workflowPlanClarificationFor(task);
  if (
    planClarification.planClarification !== undefined &&
    (row.handler !== WORKFLOW_EFFECT_HANDLER_V2 || effectKind !== "plan")
  ) {
    throw new TypeError(
      "Workflow effect handler does not support plan clarification"
    );
  }
  const taskMetadata = Object.freeze({
    taskId: requiredTaskTitle(task["taskId"]),
    workspaceId: requiredString(task["workspaceId"], "workspaceId"),
    taskRevision: requiredInteger(task["taskRevision"], "taskRevision"),
    taskHash: requiredString(task["taskHash"], "taskHash"),
    sourceSequence: requiredInteger(task["sourceSequence"], "sourceSequence"),
    ...executionMetadata,
    ...planClarification,
  });
  return Object.freeze({
    claim: Object.freeze({
      id: row.id,
      runId: row.aggregateId,
      ownerId,
      handler: row.handler as WorkflowEffectHandler,
      idempotencyKey: row.idempotencyKey,
      effectId,
      effectKind,
      effectScope: canonicalJsonV1(effectScope),
      taskMetadata,
      ...(effectKind === "verify"
        ? {
            implementationEvidence: payload["implementationEvidence"],
            implementationChangeHash: payload["implementationChangeHash"],
          }
        : {}),
      attemptCount: row.attemptCount,
      leaseOwner: row.leaseOwner,
      fenceToken: row.fence,
    }),
    metadata: Object.freeze({
      ownerId,
      runId: row.aggregateId,
      effectId,
      effectKind,
      effectScope,
      outboxId: row.id,
      leaseOwner: row.leaseOwner,
      fence: row.fence,
    }),
  });
};

export const createWorkflowRepositoryOutboxAdapter = (
  options: WorkflowRepositoryOutboxAdapterOptions
): WorkflowOutboxPort => {
  const now = options.now ?? (() => new Date());
  const claims = new Map<string, ReturnType<typeof parseClaim>>();
  const owned = (
    input: Readonly<{ id: string; leaseOwner: string; fenceToken: number }>
  ) => {
    const parsed = claims.get(input.id);
    if (
      parsed === undefined ||
      parsed.claim.leaseOwner !== input.leaseOwner ||
      parsed.claim.fenceToken !== input.fenceToken
    ) {
      return null;
    }
    return parsed;
  };

  return Object.freeze({
    claimDueEffects: async (input) => {
      const rows = await options.repository.claimDueEffects(input);
      return rows.map((row) => {
        const parsed = parseClaim(row, input.handler);
        claims.set(row.id, parsed);
        return parsed.claim;
      });
    },
    heartbeatEffect: async (input) => {
      if (owned(input) === null) return false;
      try {
        const renewed = await options.repository.heartbeatEffect({
          id: input.id,
          leaseOwner: input.leaseOwner,
          fence: input.fenceToken,
          leaseMilliseconds: input.leaseMilliseconds,
        });
        if (!renewed) claims.delete(input.id);
        return renewed;
      } catch (error) {
        claims.delete(input.id);
        throw error;
      }
    },
    completeEffect: async (input) => {
      const parsed = owned(input);
      if (parsed === null) return false;
      try {
        const projection = await options.application.completeEffect({
          ...parsed.metadata,
          result: input.result,
        });
        return projection !== null;
      } finally {
        claims.delete(input.id);
      }
    },
    failEffect: async (input) => {
      const parsed = owned(input);
      if (parsed === null) return "unpersisted" as const;
      try {
        if (
          input.result.retryable &&
          parsed.claim.attemptCount + 1 < MAX_EFFECT_ATTEMPTS
        ) {
          const retried = await options.repository.failEffect({
            id: input.id,
            leaseOwner: input.leaseOwner,
            fence: input.fenceToken,
            error: input.result.failureCode,
            retryAt: new Date(
              now().getTime() +
                BASE_RETRY_MILLISECONDS * 2 ** parsed.claim.attemptCount
            ),
          });
          return retried ? ("retry" as const) : ("unpersisted" as const);
        }
        const projection = await options.application.failEffect({
          ...parsed.metadata,
          result: input.result,
        });
        return projection === null
          ? ("unpersisted" as const)
          : ("persisted" as const);
      } finally {
        claims.delete(input.id);
      }
    },
  });
};
