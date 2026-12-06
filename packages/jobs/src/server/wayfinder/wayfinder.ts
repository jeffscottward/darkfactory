// What: Local Wayfinder skill verification, execution adapter and workflow start service.
// Used by: packages/jobs/src/server/workflow-runtime/workflow-runtime.ts, packages/operator/src/server/wayfinder-service.ts.
import { stat } from "node:fs/promises";
import { redactEffectiveOmpOutput } from "../omp/omp.ts";
import { required } from "../shared/required.ts";
import type { WorkflowEventV1 } from "../../workflow/index.ts";
import { MAX_WORKFLOW_PLAN_SUMMARY_BYTES } from "./plan-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  canonicalJsonV1,
  MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1,
  parseWorkflowEffectScopeV1,
} from "../../workflow/index.ts";
import {
  type OmpCliAdapter,
  type OmpCommand,
  type OmpExecutionResult,
  type OmpWayfinderTrackerArtifact,
  truncateOmpUtf8,
} from "../omp/omp.ts";
import {
  capturePublishedTracker,
  persistLocalWayfinderTrackerArtifactImpl,
  publishLocalWayfinderTrackerArtifact,
  SAFE_WAYFINDER_RUN_ID,
  trackerPublicationError,
  WAYFINDER_TRACKER as WAYFINDER_TRACKER_IMPL,
  WayfinderRequestError as WayfinderRequestErrorImpl,
  type WayfinderRequestErrorCode as WayfinderRequestErrorCodeType,
  type WayfinderTrackerPublication,
} from "./wayfinder-tracker-store.ts";

export const WAYFINDER_TRACKER = WAYFINDER_TRACKER_IMPL;
export const WAYFINDER_SKILL_PATH = join(
  homedir(),
  ".agents",
  "skills",
  "wayfinder",
  "SKILL.md"
);

const MAX_WAYFINDER_SKILL_BYTES = 256 * 1024;
const SAFE_WORKFLOW_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const WAYFINDER_MANIFEST_NAME = /(?:^|\n)name:\s*wayfinder\s*(?:\n|$)/u;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

export type WayfinderAvailability = "installed" | "unavailable";

export type WayfinderStatus = Readonly<{
  availability: WayfinderAvailability;
  tracker: typeof WAYFINDER_TRACKER;
}>;

export type WayfinderRequestErrorCode = WayfinderRequestErrorCodeType;
export const WayfinderRequestError = WayfinderRequestErrorImpl;
export type WayfinderRequestError = WayfinderRequestErrorImpl;

export type WayfinderExecutionRequest = Readonly<{
  command: OmpCommand;
  workspaceId: string;
  effectKind: "plan";
  cwd: string;
  scopePaths: readonly string[];
  repositoryId: string;
  humanRequest: string;
  planClarification?: string;
  redactions?: readonly string[];
  signal?: AbortSignal;
}>;

export type WayfinderExecutionPort = Readonly<{
  status: () => Promise<WayfinderStatus>;
  execute: (request: WayfinderExecutionRequest) => Promise<OmpExecutionResult>;
}>;

export type LocalWayfinderExecutionAdapterOptions = Readonly<{
  omp: OmpCliAdapter;
  repositoriesRoot: string;
  skillPath?: string;
}>;

const unavailableStatus = (): WayfinderStatus =>
  Object.freeze({
    availability: "unavailable",
    tracker: WAYFINDER_TRACKER,
  });

const installedStatus = (): WayfinderStatus =>
  Object.freeze({
    availability: "installed",
    tracker: WAYFINDER_TRACKER,
  });

const verifiedSkillStatus = async (
  skillPath: string
): Promise<WayfinderStatus> => {
  try {
    const metadata = await stat(skillPath);
    if (
      !metadata.isFile() ||
      metadata.size <= 0 ||
      metadata.size > MAX_WAYFINDER_SKILL_BYTES
    ) {
      return unavailableStatus();
    }
    const content = await readFile(skillPath, "utf8");
    if (
      Buffer.byteLength(content) > MAX_WAYFINDER_SKILL_BYTES ||
      !WAYFINDER_MANIFEST_NAME.test(content)
    ) {
      return unavailableStatus();
    }
    return installedStatus();
  } catch {
    return unavailableStatus();
  }
};

const parseHumanRequest = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new WayfinderRequestError(
      "INVALID_WAYFINDER_REQUEST",
      "Wayfinder request is invalid"
    );
  }
  const request = value.trim();
  if (
    request.length === 0 ||
    Buffer.byteLength(request) > MAX_WORKFLOW_HUMAN_REQUEST_BYTES_V1 ||
    CONTROL_CHARACTER.test(request)
  ) {
    throw new WayfinderRequestError(
      "INVALID_WAYFINDER_REQUEST",
      "Wayfinder request is invalid"
    );
  }
  return request;
};

const parseScope = (
  repositoryId: unknown,
  paths: unknown
): Readonly<{ repositoryId: string; paths: readonly string[] }> => {
  try {
    return parseWorkflowEffectScopeV1({ repositoryId, paths });
  } catch {
    throw new WayfinderRequestError(
      "INVALID_WAYFINDER_REQUEST",
      "Wayfinder repository scope is invalid"
    );
  }
};

export const persistLocalWayfinderTrackerArtifact =
  persistLocalWayfinderTrackerArtifactImpl;

export const buildWayfinderInstruction = (
  humanRequest: string,
  scope: Readonly<{ repositoryId: string; paths: readonly string[] }>,
  runId: string,
  planClarification?: string
): string =>
  [
    "/wayfinder",
    `Tracker: ${WAYFINDER_TRACKER}.`,
    `Tracker root: ${JSON.stringify(`.scratch/${runId}`)}.`,
    "Write one non-empty map.md of at most 5120 UTF-8 bytes.",
    "Use the write tool to create map.md in the tracker root before responding.",
    "Write up to 64 non-empty issues/NN-safe-slug.md files of at most 65536 UTF-8 bytes each.",
    "Keep the tracker total at most 524288 bytes.",
    "Do not write to .scratch siblings or any other repository path.",
    ...(planClarification === undefined
      ? [`Human request: ${JSON.stringify(humanRequest)}.`]
      : [
          `Human request: ${JSON.stringify(humanRequest)}.`,
          `Requested plan changes: ${JSON.stringify(planClarification)}.`,
        ]),
    `Bounded repository scope: ${canonicalJsonV1(scope)}.`,
    "Chart the route only. Do not execute the destination work.",
  ].join("\n");

const canonicalWayfinderResult = (
  command: OmpCommand,
  artifact: OmpWayfinderTrackerArtifact,
  redactions: readonly string[] = [],
  trackerRedacted = false,
  lifecycle?: OmpExecutionResult["lifecycle"]
): OmpExecutionResult => {
  const trackerHasRedaction = artifact.entries.some((entry) =>
    entry.content.includes("[REDACTED]")
  );
  const map = required(
    artifact.entries.find((entry) => entry.path === "map.md"),
    "Wayfinder map entry"
  );
  const review = [
    "# Wayfinder plan",
    map.content.trim(),
    "",
    "## Integrity",
    `Tracker digest: ${artifact.digest}`,
    `Map digest: ${map.digest}`,
  ].join("\n");
  const redacted = redactEffectiveOmpOutput(review, redactions);
  const bounded = truncateOmpUtf8(
    redacted.value,
    MAX_WORKFLOW_PLAN_SUMMARY_BYTES
  );
  return Object.freeze({
    command,
    status: "succeeded",
    exitCode: 0,
    signal: null,
    durationMs: 0,
    output: Object.freeze({
      stdout: bounded.value,
      stderr: "",
      stdoutBytes: bounded.bytes,
      stderrBytes: 0,
      truncated: bounded.truncated,
      redacted: trackerRedacted || trackerHasRedaction || redacted.redacted,
    }),
    change: null,
    verification: null,
    implementationArtifact: null,
    ...(lifecycle === undefined ? {} : { lifecycle }),
  });
};

export const createLocalWayfinderExecutionAdapter = (
  options: LocalWayfinderExecutionAdapterOptions
): WayfinderExecutionPort => {
  if (
    !isAbsolute(options.repositoriesRoot) ||
    options.repositoriesRoot.includes("\0")
  ) {
    throw trackerPublicationError();
  }
  const skillPath = options.skillPath ?? WAYFINDER_SKILL_PATH;
  const status = (): Promise<WayfinderStatus> => verifiedSkillStatus(skillPath);

  return Object.freeze({
    status,
    execute: async (input) => {
      const humanRequest = parseHumanRequest(input.humanRequest);
      const planClarification =
        input.planClarification === undefined
          ? undefined
          : parseHumanRequest(input.planClarification);
      const scope = parseScope(input.repositoryId, input.scopePaths);
      if (!SAFE_WAYFINDER_RUN_ID.test(input.workspaceId)) {
        throw new WayfinderRequestError(
          "INVALID_WAYFINDER_REQUEST",
          "Wayfinder run identity is invalid"
        );
      }
      if (input.effectKind !== "plan") {
        throw new WayfinderRequestError(
          "INVALID_WAYFINDER_REQUEST",
          "Wayfinder execution mode is invalid"
        );
      }
      const replay = await capturePublishedTracker(
        options.repositoriesRoot,
        scope.repositoryId,
        input.workspaceId
      );
      if (replay !== null) {
        return canonicalWayfinderResult(
          input.command,
          replay,
          input.redactions
        );
      }

      const availability = await status();
      if (availability.availability !== "installed") {
        throw new WayfinderRequestError(
          "WAYFINDER_UNAVAILABLE",
          "Wayfinder is unavailable"
        );
      }
      const result = await options.omp.execute({
        command: input.command,
        workspaceId: input.workspaceId,
        effectKind: "plan",
        instruction: buildWayfinderInstruction(
          humanRequest,
          scope,
          input.workspaceId,
          planClarification
        ),
        cwd: scope.repositoryId,
        scopePaths: scope.paths,
        skillProfile: "wayfinder",
        ...(input.redactions === undefined
          ? {}
          : { redactions: input.redactions }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      const { wayfinderTrackerArtifact, ...ordinaryResult } = result;
      const strippedResult = Object.freeze(ordinaryResult);
      if (result.status !== "succeeded") return strippedResult;
      let publication: WayfinderTrackerPublication;
      try {
        if (wayfinderTrackerArtifact === undefined) {
          throw trackerPublicationError();
        }
        publication = await publishLocalWayfinderTrackerArtifact({
          repositoriesRoot: options.repositoriesRoot,
          repositoryId: scope.repositoryId,
          runId: input.workspaceId,
          artifact: wayfinderTrackerArtifact,
          ...(input.redactions === undefined
            ? {}
            : { redactions: input.redactions }),
        });
      } catch {
        try {
          await result.lifecycle?.finalize("unpersisted");
        } catch {
          // Publication failure remains the authoritative typed failure.
        }
        throw trackerPublicationError();
      }
      if (!publication.published) {
        try {
          await result.lifecycle?.finalize("unpersisted");
        } catch {
          // The valid race winner remains authoritative.
        }
        return canonicalWayfinderResult(
          input.command,
          publication.artifact,
          input.redactions,
          publication.redacted
        );
      }
      return canonicalWayfinderResult(
        input.command,
        publication.artifact,
        input.redactions,
        publication.redacted,
        result.lifecycle
      );
    },
  });
};

export type WayfinderStartInput = Readonly<{
  ownerId: string;
  repositoryId: string;
  paths: readonly string[];
  request: string;
}>;

export type WayfinderQueuedRun = Readonly<{
  runId: string;
  status: "queued";
  tracker: typeof WAYFINDER_TRACKER;
}>;

export type WayfinderWorkflowQueuePort = Readonly<{
  createRun: (
    input: Readonly<{
      ownerId: string;
      runId: string;
      event: Extract<WorkflowEventV1, { type: "RUN_SUBMITTED" }>;
    }>
  ) => Promise<unknown>;
}>;

export type WayfinderWorkflowService = Readonly<{
  status: () => Promise<WayfinderStatus>;
  start: (input: WayfinderStartInput) => Promise<WayfinderQueuedRun>;
}>;

export type WayfinderWorkflowServiceOptions = Readonly<{
  queue: WayfinderWorkflowQueuePort;
  execution: WayfinderExecutionPort;
  authorizeRepository: (ownerId: string, repositoryId: string) => boolean;
  generateId?: () => string;
  now?: () => Date;
}>;

const hashFor = (value: unknown): string =>
  createHash("sha256").update(canonicalJsonV1(value)).digest("hex");

export const createWayfinderWorkflowService = (
  options: WayfinderWorkflowServiceOptions
): WayfinderWorkflowService => {
  const generateId =
    options.generateId ?? (() => `run-wayfinder-${randomUUID()}`);
  const now = options.now ?? (() => new Date());

  return Object.freeze({
    status: options.execution.status,
    start: async (input) => {
      if (!SAFE_WORKFLOW_IDENTIFIER.test(input.ownerId)) {
        throw new WayfinderRequestError(
          "INVALID_WAYFINDER_REQUEST",
          "Wayfinder owner is invalid"
        );
      }
      const scope = parseScope(input.repositoryId, input.paths);
      const humanRequest = parseHumanRequest(input.request);
      if (!options.authorizeRepository(input.ownerId, scope.repositoryId)) {
        throw new WayfinderRequestError(
          "WAYFINDER_FORBIDDEN",
          "Wayfinder repository access is denied"
        );
      }
      const availability = await options.execution.status();
      if (availability.availability !== "installed") {
        throw new WayfinderRequestError(
          "WAYFINDER_UNAVAILABLE",
          "Wayfinder is unavailable"
        );
      }

      const runId = generateId();
      if (!SAFE_WAYFINDER_RUN_ID.test(runId)) {
        throw new WayfinderRequestError(
          "INVALID_WAYFINDER_REQUEST",
          "Wayfinder run identity is invalid"
        );
      }
      const taskHash = hashFor({
        executionMode: "wayfinder",
        humanRequest,
        scope,
        tracker: WAYFINDER_TRACKER,
      });
      await options.queue.createRun({
        ownerId: input.ownerId,
        runId,
        event: {
          type: "RUN_SUBMITTED",
          eventId: `submit-${runId}`,
          eventVersion: 1,
          machineVersion: 1,
          occurredAt: now().toISOString(),
          taskId: humanRequest,
          workspaceId: scope.repositoryId,
          taskRevision: 1,
          taskHash,
          scope,
          executionMode: "wayfinder",
          humanRequest,
        },
      });
      return Object.freeze({
        runId,
        status: "queued",
        tracker: WAYFINDER_TRACKER,
      });
    },
  });
};
