// What: Workflow projection verification, approval binding IDs and evidence validators.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts and workflow-runtime/application.ts.
import {
  createInitialWorkflowSnapshotV1,
  type WorkflowEffectKindV1,
  type WorkflowEventV1,
} from "../../workflow/index.ts";
import { isWorkflowError } from "../shared/workflow-error.ts";
import {
  canonicalJsonV1,
  hashWorkflowEffectProposalV1,
  isWorkflowRelativePathV1,
  sha256Hex,
  verifyWorkflowProjectionV1,
  WORKFLOW_MACHINE_ID,
  WORKFLOW_MACHINE_VERSION,
  type WorkflowEffectV1,
  type WorkflowJournalEntryV1,
  type WorkflowSnapshotV1,
} from "../../workflow/index.ts";
import {
  DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES,
  MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES,
  OMP_IMPLEMENTATION_ARTIFACT_IDENTITY,
  OMP_VERIFIER_ARGV_IDENTITY,
  OMP_VERIFIER_COMMAND_IDENTITY,
  OMP_VERIFIER_CONFIG_DIGEST,
  ompVerificationDigestFor,
} from "../omp/omp.ts";
import {
  parseWorkflowPlanEvidenceV1,
  type WorkflowPlanEvidenceV1,
} from "../wayfinder/plan-evidence.ts";
import type {
  PersistedWorkflowSnapshot,
  WorkflowEffectInput,
  WorkflowProjection,
} from "../workflow-repository/workflow-repository.ts";
import {
  WORKFLOW_EFFECT_HANDLER_V2,
  type WorkflowEffectCompletion,
} from "../workflow-worker/workflow-worker.ts";
import {
  type VerifiedWorkflowProjection,
  WorkflowProjectionVerificationError,
} from "./types.ts";

const snapshotFrom = (projection: WorkflowProjection): WorkflowSnapshotV1 => {
  if (
    projection.snapshot.machineId !== WORKFLOW_MACHINE_ID ||
    projection.snapshot.machineVersion !== WORKFLOW_MACHINE_VERSION
  ) {
    throw new WorkflowProjectionVerificationError(
      "Unsupported workflow snapshot version"
    );
  }
  return {
    machineId: WORKFLOW_MACHINE_ID,
    machineVersion: WORKFLOW_MACHINE_VERSION,
    state: projection.snapshot.state,
    sequence: projection.snapshot.sequence,
    journalHeadHash: projection.snapshot.journalHeadHash,
    context: projection.snapshot
      .context as unknown as WorkflowSnapshotV1["context"],
  };
};

const journalFrom = (
  projection: WorkflowProjection
): readonly WorkflowJournalEntryV1[] =>
  projection.journal.map((entry) => ({
    sequence: entry.sequence,
    previousHash: entry.previousHash,
    hash: entry.hash,
    event: entry.event as unknown as WorkflowEventV1,
  }));

export const verifyProjection = (
  projection: WorkflowProjection
): VerifiedWorkflowProjection => {
  const snapshot = snapshotFrom(projection);
  const journal = journalFrom(projection);
  const initialSnapshot = createInitialWorkflowSnapshotV1({
    runId: projection.run.id,
    ownerId: projection.run.ownerId,
  });
  const integrity = verifyWorkflowProjectionV1({
    initialSnapshot,
    snapshot,
    journal,
  });
  if (!integrity.ok) {
    throw new WorkflowProjectionVerificationError(integrity.reason);
  }
  return Object.freeze({ persistence: projection, snapshot, journal });
};

export const persistedSnapshot = (
  snapshot: WorkflowSnapshotV1
): PersistedWorkflowSnapshot => {
  const pending = snapshot.context.pendingEffect;
  return {
    machineId: snapshot.machineId,
    machineVersion: snapshot.machineVersion,
    state: snapshot.state,
    sequence: snapshot.sequence,
    journalHeadHash: snapshot.journalHeadHash,
    context:
      snapshot.context as unknown as PersistedWorkflowSnapshot["context"],
    ...(pending === null
      ? {}
      : {
          effectHash: hashWorkflowEffectProposalV1(pending),
          effectScope: canonicalJsonV1(pending.scope),
        }),
  };
};

export const persistedEffects = (
  ownerId: string,
  effects: readonly WorkflowEffectV1[]
): readonly WorkflowEffectInput[] =>
  effects.map((effect) => ({
    id: effect.id,
    handler: WORKFLOW_EFFECT_HANDLER_V2,
    idempotencyKey: effect.idempotencyKey,
    eventType: "WORKFLOW_EFFECT_REQUESTED",
    payload: {
      ownerId,
      effectId: effect.id,
      effectKind: effect.kind,
      effectScope: effect.scope,
      task: effect.payload,
    } as unknown as WorkflowEffectInput["payload"],
  }));

export const workflowApprovalIdFor = (snapshot: WorkflowSnapshotV1): string => {
  const pending = snapshot.context.pendingEffect;
  if (snapshot.state !== "awaitingApproval" || pending?.kind !== "implement") {
    throw new Error(
      "Workflow approval requires an awaiting implementation effect"
    );
  }
  return `approval-${sha256Hex(
    canonicalJsonV1({
      runId: snapshot.context.runId,
      sequence: snapshot.sequence,
      journalHeadHash: snapshot.journalHeadHash,
      effectHash: hashWorkflowEffectProposalV1(pending),
    })
  )}`;
};

export const completionEventId = (effectId: string): string =>
  `effect-${effectId}-succeeded`;
export const failureEventId = (effectId: string): string =>
  `effect-${effectId}-failed`;
export const evidenceIdFor = (
  effectId: string,
  status: "succeeded" | "failed"
): string => {
  return `evidence-${effectId}-${status}`;
};
export const validImplementationArtifact = (
  result: WorkflowEffectCompletion
): boolean => {
  const artifact = result.implementationArtifact;
  if (
    artifact === undefined ||
    artifact === null ||
    artifact.identity !== OMP_IMPLEMENTATION_ARTIFACT_IDENTITY ||
    !Number.isSafeInteger(artifact.bytes) ||
    artifact.bytes <= 0 ||
    artifact.bytes > MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES ||
    Buffer.byteLength(artifact.content) !== artifact.bytes ||
    !/^[a-f0-9]{64}$/u.test(artifact.digest) ||
    sha256Hex(artifact.content) !== artifact.digest
  ) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(artifact.content);
  } catch {
    return false;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray((parsed as { entries?: unknown }).entries) ||
    JSON.stringify(parsed) !== artifact.content
  ) {
    return false;
  }
  const entries = (
    parsed as {
      entries: readonly Readonly<Record<string, unknown>>[];
    }
  ).entries;
  if (
    entries.length === 0 ||
    entries.length > 512 ||
    entries.length !== result.changedPaths.length
  ) {
    return false;
  }
  const paths: string[] = [];
  for (const entry of entries) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      !isWorkflowRelativePathV1(entry["path"])
    ) {
      return false;
    }
    const path = entry["path"] as string;
    const kind = entry["kind"];
    const keys = Object.keys(entry).sort().join(",");
    if ((kind === "directory" || kind === "deleted") && keys !== "kind,path") {
      return false;
    }
    if (
      kind === "symlink" &&
      (keys !== "kind,path,target" ||
        typeof entry["target"] !== "string" ||
        Buffer.byteLength(entry["target"]) > 4096 ||
        /[\u0000]/u.test(entry["target"]))
    ) {
      return false;
    }
    if (kind === "file") {
      const contentBase64 = entry["contentBase64"];
      const mode = entry["mode"];
      if (
        keys !== "contentBase64,kind,mode,path" ||
        typeof contentBase64 !== "string" ||
        !Number.isSafeInteger(mode) ||
        (mode as number) < 0 ||
        (mode as number) > 0o777 ||
        Buffer.from(contentBase64, "base64").toString("base64") !==
          contentBase64
      ) {
        return false;
      }
    } else if (!["directory", "deleted", "symlink"].includes(String(kind))) {
      return false;
    }
    paths.push(path);
  }
  return JSON.stringify(paths) === JSON.stringify(result.changedPaths);
};

export const validVerificationEvidence = (
  result: WorkflowEffectCompletion,
  expectedChangeDigest: string
): boolean => {
  const verification = result.verification;
  if (
    verification === undefined ||
    verification === null ||
    verification.commandIdentity !== OMP_VERIFIER_COMMAND_IDENTITY ||
    !/^sha256:[a-f0-9]{64}$/u.test(verification.imageDigest) ||
    verification.configDigest !== OMP_VERIFIER_CONFIG_DIGEST ||
    verification.argvIdentity !== OMP_VERIFIER_ARGV_IDENTITY ||
    verification.implementationChangeDigest !== expectedChangeDigest ||
    result.changeHash !== expectedChangeDigest ||
    !/^[a-f0-9]{64}$/u.test(verification.implementationArtifactDigest) ||
    !/^[a-f0-9]{64}$/u.test(verification.manifestDigest) ||
    verification.status !== "succeeded" ||
    verification.exitCode !== 0 ||
    !Number.isSafeInteger(verification.durationMs) ||
    verification.durationMs < 0 ||
    !Number.isSafeInteger(verification.resultBytes) ||
    verification.resultBytes <= 0 ||
    verification.resultBytes > DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES ||
    Buffer.byteLength(verification.resultSummary) !==
      verification.resultBytes ||
    verification.resultSummary.trim().length === 0 ||
    !/^[a-f0-9]{64}$/u.test(verification.digest ?? "")
  ) {
    return false;
  }
  return (
    ompVerificationDigestFor({
      commandIdentity: OMP_VERIFIER_COMMAND_IDENTITY,
      imageDigest: verification.imageDigest,
      configDigest: verification.configDigest,
      argvIdentity: OMP_VERIFIER_ARGV_IDENTITY,
      implementationChangeDigest: verification.implementationChangeDigest,
      implementationArtifactDigest: verification.implementationArtifactDigest,
      manifestDigest: verification.manifestDigest,
      exitCode: 0,
      resultSummary: verification.resultSummary,
    }) === verification.digest
  );
};

export const completionPlanEvidence = (
  effectKind: WorkflowEffectKindV1,
  result: WorkflowEffectCompletion
): WorkflowPlanEvidenceV1 | null => {
  if (effectKind === "plan") {
    try {
      return parseWorkflowPlanEvidenceV1(result.plan);
    } catch (error) {
      if (isWorkflowError(error, "PLAN_EVIDENCE")) {
        throw new WorkflowProjectionVerificationError(
          "plan completion lacks digest-bound review evidence"
        );
      }
      throw error;
    }
  } else if (result.plan === null) {
    return null;
  } else {
    throw new WorkflowProjectionVerificationError(
      "non-plan completion contains plan evidence"
    );
  }
};
