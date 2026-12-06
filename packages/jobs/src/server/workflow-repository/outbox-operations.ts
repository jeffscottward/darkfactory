// What: Workflow outbox effect leasing, heartbeats, failure handling and retained resource claims.
// Used by: packages/jobs/src/server/workflow-repository/workflow-repository.ts and workflow-repository/finalize-effect.ts.
import type {
  JsonObject,
  WorkflowRetainedResourceLeaseInput,
} from "./types.ts";
import type { OutboxEvent } from "@darkfactory/db/schema";
import type { DatabaseExecutor } from "@darkfactory/db/server";
import { sql } from "drizzle-orm";
import { redactText } from "./codec.ts";
import { boundedInteger, requireNonBlank } from "./cursors.ts";
import {
  type ClaimDueWorkflowEffectsInput,
  type ClaimWorkflowRetainedResourcesInput,
  DEFAULT_CLAIM_LIMIT,
  DEFAULT_LEASE_MILLISECONDS,
  type FailWorkflowEffectInput,
  type FailWorkflowRetainedResourceInput,
  type HeartbeatWorkflowEffectInput,
  type HeartbeatWorkflowRetainedResourceInput,
  MAX_CLAIM_LIMIT,
  MAX_ERROR_BYTES,
  MAX_LEASE_MILLISECONDS,
  type QueryRows,
  type ReleaseWorkflowRetainedResourceInput,
  WorkflowPersistenceInputError,
  type WorkflowRepository,
} from "./types.ts";

const mapOutboxRow = (
  row: Readonly<{
    id: string;
    event_type: string;
    aggregate_type: string;
    aggregate_id: string;
    payload: JsonObject;
    occurred_at: Date;
    published_at: Date | null;
    attempt_count: number;
    handler: string;
    idempotency_key: string | null;
    request_hash: string | null;
    available_at: Date;
    lease_owner: string | null;
    lease_expires_at: Date | null;
    fence: number | string;
    last_error: string | null;
    dead_at: Date | null;
  }>
): OutboxEvent => ({
  id: row.id,
  eventType: row.event_type,
  aggregateType: row.aggregate_type,
  aggregateId: row.aggregate_id,
  payload: row.payload,
  occurredAt: row.occurred_at,
  publishedAt: row.published_at,
  attemptCount: row.attempt_count,
  handler: row.handler,
  idempotencyKey: row.idempotency_key,
  requestHash: row.request_hash,
  availableAt: row.available_at,
  leaseOwner: row.lease_owner,
  leaseExpiresAt: row.lease_expires_at,
  fence: Number(row.fence),
  lastError: row.last_error,
  deadAt: row.dead_at,
});

const validateLease = (leaseMilliseconds: number | undefined): number => {
  return boundedInteger(
    leaseMilliseconds ?? DEFAULT_LEASE_MILLISECONDS,
    1,
    MAX_LEASE_MILLISECONDS,
    "leaseMilliseconds"
  );
};

export const createWorkflowOutboxOperations = (
  database: DatabaseExecutor
): Pick<
  WorkflowRepository,
  | "claimDueEffects"
  | "heartbeatEffect"
  | "failEffect"
  | "claimRetainedResources"
  | "heartbeatRetainedResource"
  | "releaseRetainedResource"
  | "completeRetainedResource"
  | "failRetainedResource"
> => ({
  claimDueEffects: async (input: ClaimDueWorkflowEffectsInput) => {
    requireNonBlank(input.handler, "handler");
    requireNonBlank(input.leaseOwner, "leaseOwner");
    const limit = boundedInteger(
      input.limit ?? DEFAULT_CLAIM_LIMIT,
      1,
      MAX_CLAIM_LIMIT,
      "limit"
    );
    const leaseMilliseconds = validateLease(input.leaseMilliseconds);
    const result = await database.execute(sql`
        with settings(handler, claim_limit) as (
          values (${input.handler}::text, ${limit}::integer)
        ),
        recoverable as (
          select effect.id, terminal.event_id
          from outbox_events as effect
          cross join settings
          join lateral (
            select journal.event_id
            from workflow_journal as journal
            where journal.run_id = effect.aggregate_id
              and journal.event_id in (
                'effect-' || (effect.payload ->> 'effectId') || '-succeeded',
                'effect-' || (effect.payload ->> 'effectId') || '-failed'
              )
              and exists (
                select 1
                from workflow_evidence as evidence
                where evidence.run_id = effect.aggregate_id
                  and evidence.id =
                    'evidence-' || (effect.payload ->> 'effectId') ||
                    case
                      when journal.event_id =
                        'effect-' || (effect.payload ->> 'effectId') || '-succeeded'
                      then '-succeeded'
                      else '-failed'
                    end
              )
              and (
                journal.event_id =
                  'effect-' || (effect.payload ->> 'effectId') || '-failed'
                or (effect.payload ->> 'effectKind') <> 'plan'
                or exists (
                  select 1
                  from workflow_approvals as approval
                  where approval.run_id = effect.aggregate_id
                    and approval.snapshot_sequence = journal.sequence
                )
              )
            order by journal.sequence desc
            limit 1
          ) as terminal on true
          where effect.handler = settings.handler
            and effect.aggregate_type = 'workflow_run'
            and effect.published_at is null
            and effect.dead_at is null
            and effect.available_at <= clock_timestamp()
            and (
              effect.lease_expires_at is null
              or effect.lease_expires_at <= clock_timestamp()
            )
          order by effect.available_at, effect.id
          limit (select claim_limit from settings)
          for no key update of effect skip locked
        ),
        recovered as (
          update outbox_events as effect
          set published_at = case
                when recoverable.event_id =
                  'effect-' || (effect.payload ->> 'effectId') || '-succeeded'
                then clock_timestamp()
                else null
              end,
              dead_at = case
                when recoverable.event_id =
                  'effect-' || (effect.payload ->> 'effectId') || '-failed'
                then clock_timestamp()
                else null
              end,
              lease_owner = null,
              lease_expires_at = null
          from recoverable
          where effect.id = recoverable.id
          returning effect.id
        ),
        current_workflow_effects as (
          select effect.id,
            implementation_evidence.data as implementation_evidence_data,
            snapshot.context ->> 'changeHash' as implementation_change_hash
          from outbox_events as effect
          join workflow_runs as workflow_run
            on workflow_run.id = effect.aggregate_id
          join workflow_snapshots as snapshot
            on snapshot.run_id = workflow_run.id
          left join lateral (
            select evidence.data
            from workflow_evidence as evidence
            where evidence.run_id = workflow_run.id
              and evidence.id =
                snapshot.context ->> 'implementationEvidenceId'
              and evidence.kind = 'implement.succeeded'
            limit 1
          ) as implementation_evidence
            on effect.payload ->> 'effectKind' = 'verify'
          where effect.aggregate_type = 'workflow_run'
            and workflow_run.state in ('planning', 'implementing', 'verifying')
            and (
              (workflow_run.state = 'planning' and effect.payload ->> 'effectKind' = 'plan')
              or (
                workflow_run.state = 'implementing'
                and effect.payload ->> 'effectKind' = 'implement'
              )
              or (
                workflow_run.state = 'verifying'
                and effect.payload ->> 'effectKind' = 'verify'
              )
            )
            and workflow_run.owner_id = effect.payload ->> 'ownerId'
            and snapshot.sequence = workflow_run.head_sequence
            and snapshot.journal_head_hash = workflow_run.head_hash
            and snapshot.state = workflow_run.state
            and snapshot.context ->> 'ownerId' = workflow_run.owner_id
            and snapshot.effect_hash is not null
            and snapshot.effect_scope is not null
            and jsonb_typeof(snapshot.context -> 'pendingEffect') = 'object'
            and snapshot.context -> 'pendingEffect' ->> 'kind' =
              effect.payload ->> 'effectKind'
            and snapshot.context -> 'pendingEffect' -> 'scope' =
              effect.payload -> 'effectScope'
            and snapshot.context -> 'pendingEffect' -> 'payload' =
              effect.payload -> 'task'
        ),
        stale as (
          select effect.id
          from outbox_events as effect
          cross join settings
          where effect.handler = settings.handler
            and effect.aggregate_type = 'workflow_run'
            and effect.published_at is null
            and effect.dead_at is null
            and effect.available_at <= clock_timestamp()
            and (
              effect.lease_expires_at is null
              or effect.lease_expires_at <= clock_timestamp()
            )
            and not exists (
              select 1 from recovered where recovered.id = effect.id
            )
            and not exists (
              select 1
              from current_workflow_effects as current_effect
              where current_effect.id = effect.id
            )
          order by effect.available_at, effect.id
          limit (select claim_limit from settings)
          for no key update of effect skip locked
        ),
        staled as (
          update outbox_events as effect
          set dead_at = clock_timestamp(),
              last_error = 'workflow effect is no longer current',
              lease_owner = null,
              lease_expires_at = null,
              fence = effect.fence + 1
          from stale
          where effect.id = stale.id
          returning effect.id
        ),
        due as (
          select effect.id, current_effect.implementation_evidence_data,
            current_effect.implementation_change_hash
          from outbox_events as effect
          cross join settings
          join current_workflow_effects as current_effect
            on current_effect.id = effect.id
          where effect.handler = settings.handler
            and effect.aggregate_type = 'workflow_run'
            and effect.published_at is null
            and effect.dead_at is null
            and effect.available_at <= clock_timestamp()
            and (
              effect.lease_expires_at is null
              or effect.lease_expires_at <= clock_timestamp()
            )
            and not exists (
              select 1 from recovered where recovered.id = effect.id
            )
            and not exists (
              select 1 from staled where staled.id = effect.id
            )
          order by effect.available_at, effect.id
          limit (select claim_limit from settings)
          for no key update of effect skip locked
        )
        update outbox_events as claimed
        set lease_owner = ${input.leaseOwner},
            lease_expires_at = clock_timestamp() + ${leaseMilliseconds} * interval '1 millisecond',
            fence = claimed.fence + 1
        from due
        where claimed.id = due.id
        returning claimed.id, claimed.event_type, claimed.aggregate_type,
          claimed.aggregate_id,
          case
            when claimed.payload ->> 'effectKind' = 'verify'
            then jsonb_set(
              jsonb_set(
                claimed.payload,
                '{implementationEvidence}',
                coalesce(due.implementation_evidence_data, 'null'::jsonb),
                true
              ),
              '{implementationChangeHash}',
              coalesce(to_jsonb(due.implementation_change_hash), 'null'::jsonb),
              true
            )
            else claimed.payload
          end as payload,
          claimed.occurred_at, claimed.published_at, claimed.attempt_count,
          claimed.handler,
          claimed.idempotency_key, claimed.request_hash,
          claimed.available_at, claimed.lease_owner,
          claimed.lease_expires_at, claimed.fence, claimed.last_error,
          claimed.dead_at
      `);
    return (
      result as unknown as QueryRows<Parameters<typeof mapOutboxRow>[0]>
    ).rows.map(mapOutboxRow);
  },

  heartbeatEffect: async (input: HeartbeatWorkflowEffectInput) => {
    const leaseMilliseconds = validateLease(input.leaseMilliseconds);
    const result = await database.execute(sql`
        update outbox_events
        set lease_expires_at = clock_timestamp() + ${leaseMilliseconds} * interval '1 millisecond'
        where id = ${input.id}
          and lease_owner = ${input.leaseOwner}
          and fence = ${input.fence}
          and lease_expires_at > clock_timestamp()
          and published_at is null
          and dead_at is null
        returning id
      `);
    return (result as unknown as QueryRows<{ id: string }>).rows.length === 1;
  },

  failEffect: async (input: FailWorkflowEffectInput) => {
    const error = redactText(input.error, MAX_ERROR_BYTES, "error");
    const result = await database.execute(sql`
        update outbox_events
        set attempt_count = attempt_count + 1,
            last_error = ${error},
            available_at = ${input.retryAt},
            lease_owner = null,
            lease_expires_at = null
        where id = ${input.id}
          and lease_owner = ${input.leaseOwner}
          and fence = ${input.fence}
          and lease_expires_at > clock_timestamp()
          and published_at is null
          and dead_at is null
        returning id
      `);
    return (result as unknown as QueryRows<{ id: string }>).rows.length === 1;
  },

  claimRetainedResources: async (
    input: ClaimWorkflowRetainedResourcesInput
  ) => {
    requireNonBlank(input.leaseOwner, "cleanup.leaseOwner");
    const limit = boundedInteger(input.limit ?? 8, 1, 32, "cleanup.limit");
    const leaseMilliseconds = validateLease(input.leaseMilliseconds);
    const result = await database.execute(sql`
        with due as (
          select resource.run_id
          from workflow_omp_resources as resource
          join workflow_runs as run
            on run.id = resource.run_id
           and run.owner_id = resource.owner_id
          join workflow_evidence as evidence
            on evidence.id = resource.evidence_id
           and evidence.run_id = resource.run_id
          where resource.cleanup_requested_at is not null
            and resource.cleanup_requested_at <= clock_timestamp()
            and resource.dead_at is null
            and (
              resource.lease_expires_at is null
              or resource.lease_expires_at <= clock_timestamp()
            )
          order by resource.cleanup_requested_at, resource.run_id
          limit ${limit}
          for no key update of resource skip locked
        ),
        claimed as (
          update workflow_omp_resources as resource
          set lease_owner = ${input.leaseOwner},
              lease_expires_at =
                clock_timestamp() + ${leaseMilliseconds} * interval '1 millisecond',
              fence = resource.fence + 1,
              updated_at = clock_timestamp()
          from due
          where resource.run_id = due.run_id
          returning resource.run_id, resource.owner_id, resource.evidence_id,
            resource.lease_owner, resource.fence
        )
        select claimed.run_id, claimed.owner_id, claimed.evidence_id,
          claimed.lease_owner, claimed.fence, evidence.data as evidence_data
        from claimed
        join workflow_evidence as evidence
          on evidence.id = claimed.evidence_id
         and evidence.run_id = claimed.run_id
        order by claimed.run_id
      `);
    return (
      result as unknown as QueryRows<{
        run_id: string;
        owner_id: string;
        evidence_id: string;
        lease_owner: string;
        fence: number | string;
        evidence_data: JsonObject;
      }>
    ).rows.map((row) =>
      Object.freeze({
        runId: row.run_id,
        ownerId: row.owner_id,
        evidenceId: row.evidence_id,
        evidenceData: row.evidence_data,
        leaseOwner: row.lease_owner,
        fence: Number(row.fence),
      })
    );
  },

  heartbeatRetainedResource: async (
    input: HeartbeatWorkflowRetainedResourceInput
  ) => {
    requireNonBlank(input.runId, "cleanup.runId");
    requireNonBlank(input.leaseOwner, "cleanup.leaseOwner");
    boundedInteger(input.fence, 1, Number.MAX_SAFE_INTEGER, "cleanup.fence");
    const leaseMilliseconds = validateLease(input.leaseMilliseconds);
    const result = await database.execute(sql`
        update workflow_omp_resources
        set lease_expires_at =
              clock_timestamp() + ${leaseMilliseconds} * interval '1 millisecond',
            updated_at = clock_timestamp()
        where run_id = ${input.runId}
          and lease_owner = ${input.leaseOwner}
          and fence = ${input.fence}
          and lease_expires_at > clock_timestamp()
          and cleanup_requested_at is not null
          and dead_at is null
        returning run_id
      `);
    return (
      (result as unknown as QueryRows<{ run_id: string }>).rows.length === 1
    );
  },

  releaseRetainedResource: async (
    input: ReleaseWorkflowRetainedResourceInput
  ) => {
    requireNonBlank(input.runId, "cleanup.runId");
    requireNonBlank(input.leaseOwner, "cleanup.leaseOwner");
    boundedInteger(input.fence, 1, Number.MAX_SAFE_INTEGER, "cleanup.fence");
    if (
      input.retryAt !== undefined &&
      !(
        input.retryAt instanceof Date &&
        Number.isFinite(input.retryAt.getTime())
      )
    ) {
      throw new WorkflowPersistenceInputError(
        "cleanup.retryAt must be a valid date"
      );
    }
    const retryAt = input.retryAt ?? null;
    const result = await database.execute(sql`
        update workflow_omp_resources
        set lease_owner = null,
            lease_expires_at = null,
            cleanup_requested_at = coalesce(${retryAt}, cleanup_requested_at),
            updated_at = clock_timestamp()
        where run_id = ${input.runId}
          and lease_owner = ${input.leaseOwner}
          and fence = ${input.fence}
          and lease_expires_at > clock_timestamp()
          and cleanup_requested_at is not null
          and dead_at is null
        returning run_id
      `);
    return (
      (result as unknown as QueryRows<{ run_id: string }>).rows.length === 1
    );
  },

  completeRetainedResource: async (
    input: WorkflowRetainedResourceLeaseInput
  ) => {
    requireNonBlank(input.runId, "cleanup.runId");
    requireNonBlank(input.leaseOwner, "cleanup.leaseOwner");
    boundedInteger(input.fence, 1, Number.MAX_SAFE_INTEGER, "cleanup.fence");
    const result = await database.execute(sql`
        delete from workflow_omp_resources
        where run_id = ${input.runId}
          and lease_owner = ${input.leaseOwner}
          and fence = ${input.fence}
          and lease_expires_at > clock_timestamp()
          and cleanup_requested_at is not null
          and dead_at is null
        returning run_id
      `);
    return (
      (result as unknown as QueryRows<{ run_id: string }>).rows.length === 1
    );
  },

  failRetainedResource: async (input: FailWorkflowRetainedResourceInput) => {
    requireNonBlank(input.runId, "cleanup.runId");
    requireNonBlank(input.leaseOwner, "cleanup.leaseOwner");
    boundedInteger(input.fence, 1, Number.MAX_SAFE_INTEGER, "cleanup.fence");
    const error = redactText(input.error, MAX_ERROR_BYTES, "cleanup.error");
    const result = await database.execute(sql`
        update workflow_omp_resources
        set lease_owner = null,
            lease_expires_at = null,
            attempt_count = attempt_count + 1,
            cleanup_requested_at = case
              when attempt_count + 1 >= 5 then cleanup_requested_at
              else clock_timestamp() +
                least(60000, (1000 * power(2, attempt_count))::integer) *
                interval '1 millisecond'
            end,
            dead_at = case
              when attempt_count + 1 >= 5 then clock_timestamp()
              else null
            end,
            last_error = ${error},
            updated_at = clock_timestamp()
        where run_id = ${input.runId}
          and lease_owner = ${input.leaseOwner}
          and fence = ${input.fence}
          and lease_expires_at > clock_timestamp()
          and cleanup_requested_at is not null
          and dead_at is null
        returning run_id
      `);
    return (
      (result as unknown as QueryRows<{ run_id: string }>).rows.length === 1
    );
  },
});
