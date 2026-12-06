// What: Pure claim validation, OMP instruction building and completion/failure mapping for the workflow worker.
// Used by: packages/jobs/src/server/workflow-worker/workflow-worker.ts.
import {
  canonicalJsonV1,
  MAX_WORKFLOW_SCOPE_BYTES,
} from "../../workflow/index.ts";
import { redactEffectiveOmpOutput } from "../omp/omp.ts";
import { createWorkflowPlanEvidenceV1 } from "../wayfinder/plan-evidence.ts";
import type { WorkflowEffectKind } from "./workflow-worker-types.ts";
import {
  MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1,
  parseWorkflowEffectScopeV1,
  type WorkflowEffectScopeV1,
} from "../../workflow/index.ts";
import {
  decodeOmpImplementationArtifact,
  type OmpExecutionResult,
  type OmpImplementationArtifact,
  type OmpImplementationRecovery,
} from "../omp/omp.ts";
import {
  type ClaimedWorkflowEffect,
  WORKFLOW_EFFECT_HANDLER_V1,
  WORKFLOW_EFFECT_HANDLER_V2,
  type WorkflowEffectCompletion,
  type WorkflowEffectFailure,
  WorkflowWorkerConfigurationError,
} from "./workflow-worker-types.ts";

export type ValidatedWorkflowClaim = Readonly<{
  scope: WorkflowEffectScopeV1;
  recovery?: OmpImplementationRecovery;
}>;

export const workflowImplementationRecoveryFromEvidenceImpl = (
  value: unknown
): Readonly<{
  scope: WorkflowEffectScopeV1;
  recovery: OmpImplementationRecovery;
}> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkflowWorkerConfigurationError(
      "Workflow implementation recovery evidence is missing"
    );
  }
  const evidence = value as Readonly<Record<string, unknown>>;
  const effectScope = evidence["effectScope"];
  const changeHash = evidence["changeHash"];
  const implementationArtifact = evidence["implementationArtifact"];
  if (
    evidence["effectKind"] !== "implement" ||
    evidence["status"] !== "succeeded" ||
    evidence["eventType"] !== "IMPLEMENTATION_SUCCEEDED" ||
    evidence["exitCode"] !== 0 ||
    typeof effectScope !== "string" ||
    typeof changeHash !== "string" ||
    typeof implementationArtifact !== "object" ||
    implementationArtifact === null ||
    Array.isArray(implementationArtifact)
  ) {
    throw new WorkflowWorkerConfigurationError(
      "Workflow implementation recovery evidence is invalid"
    );
  }
  let scope: WorkflowEffectScopeV1;
  try {
    scope = parseWorkflowEffectScopeV1(JSON.parse(effectScope));
    if (canonicalJsonV1(scope) !== effectScope) {
      throw new Error("non-canonical scope");
    }
    decodeOmpImplementationArtifact(
      implementationArtifact as OmpImplementationArtifact,
      changeHash
    );
  } catch {
    throw new WorkflowWorkerConfigurationError(
      "Workflow implementation recovery evidence is invalid"
    );
  }
  return Object.freeze({
    scope,
    recovery: Object.freeze({
      artifact: implementationArtifact as OmpImplementationArtifact,
      changeHash,
    }),
  });
};

export const SAFE_IDENTIFIER = /^[A-Za-z0-9._:/-]{1,256}$/u;

export const requirePositiveInteger = (
  value: number,
  name: string,
  maximum: number
): number => {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new WorkflowWorkerConfigurationError(
      `${name} must be a positive bounded integer`
    );
  }
  return value;
};

export const validateClaim = (
  claim: ClaimedWorkflowEffect
): ValidatedWorkflowClaim => {
  if (
    claim.handler !== WORKFLOW_EFFECT_HANDLER_V1 &&
    claim.handler !== WORKFLOW_EFFECT_HANDLER_V2
  ) {
    throw new WorkflowWorkerConfigurationError(
      "Unexpected workflow effect handler"
    );
  }
  for (const value of [
    claim.id,
    claim.runId,
    claim.ownerId,
    claim.effectId,
    claim.idempotencyKey,
  ]) {
    if (!SAFE_IDENTIFIER.test(value)) {
      throw new WorkflowWorkerConfigurationError(
        "Workflow effect identifiers must contain only safe characters"
      );
    }
  }
  if (
    claim.effectScope.length === 0 ||
    new TextEncoder().encode(claim.effectScope).byteLength >
      MAX_WORKFLOW_SCOPE_BYTES ||
    /[\u0000-\u001F\u007F]/u.test(claim.effectScope)
  ) {
    throw new WorkflowWorkerConfigurationError(
      "Workflow effect scope is invalid"
    );
  }
  let effectScope: WorkflowEffectScopeV1;
  try {
    effectScope = parseWorkflowEffectScopeV1(JSON.parse(claim.effectScope));
  } catch {
    throw new WorkflowWorkerConfigurationError(
      "Workflow effect scope is invalid"
    );
  }
  if (canonicalJsonV1(effectScope) !== claim.effectScope) {
    throw new WorkflowWorkerConfigurationError(
      "Workflow effect scope must use canonical JSON"
    );
  }
  if (claim.taskMetadata !== undefined) {
    if (
      claim.taskMetadata.taskId.length === 0 ||
      new TextEncoder().encode(claim.taskMetadata.taskId).byteLength > 1024 ||
      /[\u0000-\u001F\u007F]/u.test(claim.taskMetadata.taskId)
    ) {
      throw new WorkflowWorkerConfigurationError(
        "Workflow task title is invalid"
      );
    }
    for (const value of [
      claim.taskMetadata.workspaceId,
      claim.taskMetadata.taskHash,
    ]) {
      if (!SAFE_IDENTIFIER.test(value)) {
        throw new WorkflowWorkerConfigurationError(
          "Workflow task metadata must contain only safe identifiers"
        );
      }
    }
    if (
      !Number.isSafeInteger(claim.taskMetadata.taskRevision) ||
      claim.taskMetadata.taskRevision < 0 ||
      !Number.isSafeInteger(claim.taskMetadata.sourceSequence) ||
      claim.taskMetadata.sourceSequence < 0
    ) {
      throw new WorkflowWorkerConfigurationError(
        "Workflow task metadata is invalid"
      );
    }
    const executionMode = claim.taskMetadata.executionMode;
    const humanRequest = claim.taskMetadata.humanRequest;
    if (
      (executionMode === undefined && humanRequest !== undefined) ||
      (executionMode === "pilot" && humanRequest !== undefined) ||
      (executionMode === "wayfinder" &&
        (typeof humanRequest !== "string" ||
          humanRequest.length === 0 ||
          new TextEncoder().encode(humanRequest).byteLength >
            MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1 ||
          /[\u0000-\u001F\u007F]/u.test(humanRequest))) ||
      (executionMode !== undefined &&
        executionMode !== "pilot" &&
        executionMode !== "wayfinder")
    ) {
      throw new WorkflowWorkerConfigurationError(
        "Workflow execution metadata is invalid"
      );
    }
    const planClarification = claim.taskMetadata.planClarification;
    if (
      planClarification !== undefined &&
      (planClarification.length === 0 ||
        planClarification.trim() !== planClarification ||
        new TextEncoder().encode(planClarification).byteLength >
          MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1 ||
        /[\u0000-\u001F\u007F]/u.test(planClarification))
    ) {
      throw new WorkflowWorkerConfigurationError(
        "Workflow plan clarification is invalid"
      );
    }
    if (
      claim.handler === WORKFLOW_EFFECT_HANDLER_V1 &&
      planClarification !== undefined
    ) {
      throw new WorkflowWorkerConfigurationError(
        "Legacy workflow effects cannot carry plan clarification"
      );
    }
  }
  if (!["plan", "implement", "verify"].includes(claim.effectKind)) {
    throw new WorkflowWorkerConfigurationError(
      "Unexpected workflow effect kind"
    );
  }
  if (
    claim.effectKind !== "plan" &&
    claim.taskMetadata?.planClarification !== undefined
  ) {
    throw new WorkflowWorkerConfigurationError(
      "Workflow plan clarification belongs only to plan effects"
    );
  }
  if (!Number.isSafeInteger(claim.fenceToken) || claim.fenceToken <= 0) {
    throw new WorkflowWorkerConfigurationError("Invalid workflow effect fence");
  }
  const recovered =
    claim.effectKind === "verify"
      ? workflowImplementationRecoveryFromEvidenceImpl(
          claim.implementationEvidence
        )
      : undefined;
  if (
    recovered !== undefined &&
    (canonicalJsonV1(recovered.scope) !== canonicalJsonV1(effectScope) ||
      typeof claim.implementationChangeHash !== "string" ||
      recovered.recovery.changeHash !== claim.implementationChangeHash)
  ) {
    throw new WorkflowWorkerConfigurationError(
      "Workflow implementation recovery binding changed"
    );
  }
  return Object.freeze({
    scope: effectScope,
    ...(recovered === undefined ? {} : { recovery: recovered.recovery }),
  });
};

export const instructionFor = (
  claim: ClaimedWorkflowEffect,
  scope: WorkflowEffectScopeV1
): string => {
  const task = claim.taskMetadata;
  return [
    "Execute one bounded DarkFactory workflow effect.",
    `Run ID: ${claim.runId}.`,
    `Effect ID: ${claim.effectId}.`,
    `Effect kind: ${claim.effectKind}.`,
    `Scope: ${canonicalJsonV1(scope)}.`,
    ...(task === undefined
      ? []
      : [
          `Task title: ${JSON.stringify(task.taskId)}.`,
          `Workspace ID: ${task.workspaceId}.`,
          `Task revision: ${task.taskRevision}.`,
          `Task hash: ${task.taskHash}.`,
          `Source sequence: ${task.sourceSequence}.`,
          ...(task.planClarification === undefined
            ? []
            : [
                `Requested plan changes: ${JSON.stringify(task.planClarification)}.`,
              ]),
        ]),
  ].join(" ");
};

const completionEventFor = (
  kind: WorkflowEffectKind
): WorkflowEffectCompletion["eventType"] => {
  if (kind === "plan") return "PLAN_SUCCEEDED";
  if (kind === "implement") return "IMPLEMENTATION_SUCCEEDED";
  return "VERIFICATION_SUCCEEDED";
};

const outputMetadata = (result: OmpExecutionResult) => ({
  durationMs: result.durationMs,
  outputBytes: result.output.stdoutBytes + result.output.stderrBytes,
  outputTruncated: result.output.truncated,
  outputRedacted: result.output.redacted,
});

export const sanitizeExecutionResult = (
  result: OmpExecutionResult
): OmpExecutionResult => {
  const stdout = redactEffectiveOmpOutput(result.output.stdout);
  const stderr = redactEffectiveOmpOutput(result.output.stderr);
  if (!(stdout.redacted || stderr.redacted)) return result;
  return Object.freeze({
    ...result,
    output: Object.freeze({
      stdout: stdout.value,
      stderr: stderr.value,
      stdoutBytes: Buffer.byteLength(stdout.value),
      stderrBytes: Buffer.byteLength(stderr.value),
      truncated: result.output.truncated,
      redacted: true,
    }),
  });
};

export const completionFor = (
  claim: ClaimedWorkflowEffect,
  result: OmpExecutionResult & Readonly<{ status: "succeeded" }>
): WorkflowEffectCompletion => {
  const plan =
    claim.effectKind === "plan"
      ? createWorkflowPlanEvidenceV1(result.output)
      : null;
  return Object.freeze({
    status: "succeeded",
    eventType: completionEventFor(claim.effectKind),
    exitCode: 0,
    ...outputMetadata(result),
    changeHash:
      claim.effectKind === "plan" ? null : (result.change?.changeHash ?? null),
    changedPaths:
      claim.effectKind === "implement"
        ? (result.change?.changedPaths ?? Object.freeze([]))
        : Object.freeze([]),
    plan,
    verification:
      claim.effectKind === "verify" ? (result.verification ?? null) : null,
    implementationArtifact:
      claim.effectKind === "implement"
        ? (result.implementationArtifact ?? null)
        : null,
  });
};

export const failureFor = (
  claim: ClaimedWorkflowEffect,
  result: OmpExecutionResult &
    Readonly<{
      status: Exclude<OmpExecutionResult["status"], "succeeded">;
    }>
): WorkflowEffectFailure =>
  Object.freeze({
    status: "failed",
    eventType: "EFFECT_FAILED",
    failureCode: result.status,
    exitCode: result.exitCode,
    ...outputMetadata(result),
    changeHash:
      claim.effectKind === "plan" ? null : (result.change?.changeHash ?? null),
    changedPaths:
      claim.effectKind === "implement"
        ? (result.change?.changedPaths ?? Object.freeze([]))
        : Object.freeze([]),
    verification: result.verification ?? null,
    implementationArtifact:
      claim.effectKind === "implement"
        ? (result.implementationArtifact ?? null)
        : null,

    retryable: result.status !== "aborted",
  });

export const exceptionFailure = (): WorkflowEffectFailure =>
  Object.freeze({
    status: "failed",
    eventType: "EFFECT_FAILED",
    failureCode: "failed",
    exitCode: null,
    durationMs: 0,
    outputBytes: 0,
    outputTruncated: false,
    outputRedacted: false,
    changeHash: null,
    changedPaths: Object.freeze([]),
    verification: null,
    implementationArtifact: null,
    retryable: false,
  });

export const planEvidenceFailureFor = (
  result: OmpExecutionResult
): WorkflowEffectFailure =>
  Object.freeze({
    ...exceptionFailure(),
    ...outputMetadata(result),
  });
