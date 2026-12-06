// What: Public entrypoint for the OMP CLI adapter: sandboxed runs, verifier manifests, artifact capture and output redaction.
// Used by: packages/jobs/src/server/pilot-worker/pilot-worker.ts#createOmpCliAdapter; workflow-runtime/workflow-runtime.ts, wayfinder/wayfinder.ts, wayfinder/plan-evidence.ts.
// See: docs/debugging.md#symptom--where-to-look (OmpConfigurationError); docs/operator.md#safety.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  DEFAULT_OMP_MAX_OUTPUT_BYTES as DEFAULT_OMP_MAX_OUTPUT_BYTES_IMPL,
  DEFAULT_OMP_TIMEOUT_MS as DEFAULT_OMP_TIMEOUT_MS_IMPL,
  DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES as DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES_IMPL,
  type DecodedOmpImplementationArtifact as DecodedOmpImplementationArtifactType,
  MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES as MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES_IMPL,
  MAX_OMP_INSTRUCTION_BYTES as MAX_OMP_INSTRUCTION_BYTES_IMPL,
  MAX_OMP_REDACTIONS as MAX_OMP_REDACTIONS_IMPL,
  MAX_OMP_WAYFINDER_ISSUE_BYTES as MAX_OMP_WAYFINDER_ISSUE_BYTES_IMPL,
  MAX_OMP_WAYFINDER_ISSUES as MAX_OMP_WAYFINDER_ISSUES_IMPL,
  MAX_OMP_WAYFINDER_MAP_BYTES as MAX_OMP_WAYFINDER_MAP_BYTES_IMPL,
  MAX_OMP_WAYFINDER_TRACKER_BYTES as MAX_OMP_WAYFINDER_TRACKER_BYTES_IMPL,
  OMP_IMPLEMENTATION_ARTIFACT_IDENTITY as OMP_IMPLEMENTATION_ARTIFACT_IDENTITY_IMPL,
  OMP_VERIFIER_ARGUMENTS as OMP_VERIFIER_ARGUMENTS_IMPL,
  OMP_VERIFIER_ARGV_IDENTITY as OMP_VERIFIER_ARGV_IDENTITY_IMPL,
  OMP_VERIFIER_CACHE_TMPFS as OMP_VERIFIER_CACHE_TMPFS_IMPL,
  OMP_VERIFIER_COMMAND_IDENTITY as OMP_VERIFIER_COMMAND_IDENTITY_IMPL,
  OMP_VERIFIER_CONFIG_DIGEST as OMP_VERIFIER_CONFIG_DIGEST_IMPL,
  OMP_VERIFIER_CPUS as OMP_VERIFIER_CPUS_IMPL,
  OMP_VERIFIER_FILE_SIZE as OMP_VERIFIER_FILE_SIZE_IMPL,
  OMP_VERIFIER_MEMORY as OMP_VERIFIER_MEMORY_IMPL,
  OMP_VERIFIER_MEMORY_SWAP as OMP_VERIFIER_MEMORY_SWAP_IMPL,
  OMP_VERIFIER_NOFILE as OMP_VERIFIER_NOFILE_IMPL,
  OMP_VERIFIER_OUTPUT_TMPFS as OMP_VERIFIER_OUTPUT_TMPFS_IMPL,
  OMP_VERIFIER_PIDS as OMP_VERIFIER_PIDS_IMPL,
  OMP_VERIFIER_TMP_TMPFS as OMP_VERIFIER_TMP_TMPFS_IMPL,
  OMP_WAYFINDER_SKILLS as OMP_WAYFINDER_SKILLS_IMPL,
  OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY as OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY_IMPL,
  type OmpApprovedVerifierId as OmpApprovedVerifierIdType,
  type OmpCliAdapterOptions as OmpCliAdapterOptionsType,
  type OmpCliAdapter as OmpCliAdapterType,
  type OmpCommand as OmpCommandType,
  OmpConfigurationError as OmpConfigurationErrorImpl,
  type OmpEffectKind as OmpEffectKindType,
  type OmpExecutionLifecycle as OmpExecutionLifecycleType,
  type OmpExecutionRequest as OmpExecutionRequestType,
  type OmpExecutionResult as OmpExecutionResultType,
  type OmpExecutionStatus as OmpExecutionStatusType,
  type OmpFilesystemSandboxBackend as OmpFilesystemSandboxBackendType,
  type OmpImplementationArtifactEntry as OmpImplementationArtifactEntryType,
  type OmpImplementationArtifact as OmpImplementationArtifactType,
  type OmpImplementationRecovery as OmpImplementationRecoveryType,
  type OmpModelRelayBackend as OmpModelRelayBackendType,
  type OmpPersistenceDisposition as OmpPersistenceDispositionType,
  OmpProcessTerminationError as OmpProcessTerminationErrorImpl,
  OmpRequestError as OmpRequestErrorImpl,
  type OmpRetainedWorkspaceCleanupRequest as OmpRetainedWorkspaceCleanupRequestType,
  type OmpSanitizedOutput as OmpSanitizedOutputType,
  type OmpScopedChange as OmpScopedChangeType,
  type OmpSkillProfile as OmpSkillProfileType,
  type OmpVerificationAttempt as OmpVerificationAttemptType,
  type OmpVerifierRunnerResult as OmpVerifierRunnerResultType,
  type OmpVerifierRunner as OmpVerifierRunnerType,
  type OmpWayfinderTrackerArtifact as OmpWayfinderTrackerArtifactType,
  type OmpWayfinderTrackerEntry as OmpWayfinderTrackerEntryType,
  OmpWorkspaceBusyError as OmpWorkspaceBusyErrorImpl,
  OmpWorkspaceCleanupError as OmpWorkspaceCleanupErrorImpl,
  ompVerificationDigestFor as ompVerificationDigestForImpl,
} from "./constants-and-types.ts";
import { createOmpCliAdapter as createOmpCliAdapterImpl } from "./execute.ts";
import {
  applyOmpImplementationArtifact as applyOmpImplementationArtifactImpl,
  decodeOmpImplementationArtifact as decodeOmpImplementationArtifactImpl,
} from "./implementation-artifact.ts";
import {
  redactEffectiveOmpOutput as redactEffectiveOmpOutputImpl,
  redactOmpOutput as redactOmpOutputImpl,
  truncateOmpUtf8 as truncateOmpUtf8Impl,
} from "./redaction.ts";
import {
  dockerCleanupBudgetFor as dockerCleanupBudgetForImpl,
  dockerVerifierArgumentsFor as dockerVerifierArgumentsForImpl,
  runDockerVerifier as runDockerVerifierImpl,
} from "./verifier.ts";
import {
  isVerifierControlPath as isVerifierControlPathImpl,
  matchesTrustedVerifierManifest as matchesTrustedVerifierManifestImpl,
  type TrustedVerifierManifest as TrustedVerifierManifestType,
  trustedVerifierManifestFor as trustedVerifierManifestForImpl,
} from "./verifier-manifest.ts";
import {
  captureOmpWayfinderTrackerArtifact as captureOmpWayfinderTrackerArtifactImpl,
  sanitizeOmpWayfinderTrackerArtifact as sanitizeOmpWayfinderTrackerArtifactImpl,
  validateOmpWayfinderTrackerArtifact as validateOmpWayfinderTrackerArtifactImpl,
} from "./wayfinder-tracker.ts";

const openReadOnlyNoFollow = (path: string) =>
  open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

export const DEFAULT_OMP_TIMEOUT_MS = DEFAULT_OMP_TIMEOUT_MS_IMPL;
export const DEFAULT_OMP_MAX_OUTPUT_BYTES = DEFAULT_OMP_MAX_OUTPUT_BYTES_IMPL;
export const MAX_OMP_INSTRUCTION_BYTES = MAX_OMP_INSTRUCTION_BYTES_IMPL;
export const MAX_OMP_REDACTIONS = MAX_OMP_REDACTIONS_IMPL;
export const DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES =
  DEFAULT_OMP_VERIFIER_MAX_RESULT_BYTES_IMPL;
export const OMP_VERIFIER_COMMAND_IDENTITY = OMP_VERIFIER_COMMAND_IDENTITY_IMPL;
export const OMP_VERIFIER_CONFIG_DIGEST = OMP_VERIFIER_CONFIG_DIGEST_IMPL;
export const OMP_VERIFIER_ARGUMENTS = OMP_VERIFIER_ARGUMENTS_IMPL;
export const OMP_VERIFIER_ARGV_IDENTITY = OMP_VERIFIER_ARGV_IDENTITY_IMPL;
export const OMP_VERIFIER_MEMORY = OMP_VERIFIER_MEMORY_IMPL;
export const OMP_VERIFIER_MEMORY_SWAP = OMP_VERIFIER_MEMORY_SWAP_IMPL;
export const OMP_VERIFIER_CPUS = OMP_VERIFIER_CPUS_IMPL;
export const OMP_VERIFIER_PIDS = OMP_VERIFIER_PIDS_IMPL;
export const OMP_VERIFIER_FILE_SIZE = OMP_VERIFIER_FILE_SIZE_IMPL;
export const OMP_VERIFIER_NOFILE = OMP_VERIFIER_NOFILE_IMPL;
export const OMP_VERIFIER_OUTPUT_TMPFS = OMP_VERIFIER_OUTPUT_TMPFS_IMPL;
export const OMP_VERIFIER_CACHE_TMPFS = OMP_VERIFIER_CACHE_TMPFS_IMPL;
export const OMP_VERIFIER_TMP_TMPFS = OMP_VERIFIER_TMP_TMPFS_IMPL;
export const OMP_IMPLEMENTATION_ARTIFACT_IDENTITY =
  OMP_IMPLEMENTATION_ARTIFACT_IDENTITY_IMPL;
export const OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY =
  OMP_WAYFINDER_TRACKER_ARTIFACT_IDENTITY_IMPL;
export const MAX_OMP_WAYFINDER_MAP_BYTES = MAX_OMP_WAYFINDER_MAP_BYTES_IMPL;
export const MAX_OMP_WAYFINDER_ISSUE_BYTES = MAX_OMP_WAYFINDER_ISSUE_BYTES_IMPL;
export const MAX_OMP_WAYFINDER_ISSUES = MAX_OMP_WAYFINDER_ISSUES_IMPL;
export const MAX_OMP_WAYFINDER_TRACKER_BYTES =
  MAX_OMP_WAYFINDER_TRACKER_BYTES_IMPL;
export const MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES =
  MAX_OMP_IMPLEMENTATION_ARTIFACT_BYTES_IMPL;
export const OMP_WAYFINDER_SKILLS = OMP_WAYFINDER_SKILLS_IMPL;

export type OmpCommand = OmpCommandType;
export type OmpEffectKind = OmpEffectKindType;
export type OmpSkillProfile = OmpSkillProfileType;
export type OmpExecutionRequest = OmpExecutionRequestType;
export type OmpExecutionStatus = OmpExecutionStatusType;
export type OmpSanitizedOutput = OmpSanitizedOutputType;
export type OmpApprovedVerifierId = OmpApprovedVerifierIdType;
export type OmpVerificationAttempt = OmpVerificationAttemptType;
export type OmpImplementationArtifact = OmpImplementationArtifactType;
export type OmpWayfinderTrackerEntry = OmpWayfinderTrackerEntryType;
export type OmpWayfinderTrackerArtifact = OmpWayfinderTrackerArtifactType;
export type OmpImplementationRecovery = OmpImplementationRecoveryType;
export type OmpRetainedWorkspaceCleanupRequest =
  OmpRetainedWorkspaceCleanupRequestType;
export type OmpImplementationArtifactEntry = OmpImplementationArtifactEntryType;
export type DecodedOmpImplementationArtifact =
  DecodedOmpImplementationArtifactType;
export type OmpPersistenceDisposition = OmpPersistenceDispositionType;
export type OmpExecutionLifecycle = OmpExecutionLifecycleType;
export type OmpVerifierRunnerResult = OmpVerifierRunnerResultType;
export type OmpVerifierRunner = OmpVerifierRunnerType;
export type OmpScopedChange = OmpScopedChangeType;
export type OmpExecutionResult = OmpExecutionResultType;
export type OmpCliAdapter = OmpCliAdapterType;
export type OmpFilesystemSandboxBackend = OmpFilesystemSandboxBackendType;
export type OmpModelRelayBackend = OmpModelRelayBackendType;
export type OmpCliAdapterOptions = OmpCliAdapterOptionsType;
export type TrustedVerifierManifest = TrustedVerifierManifestType;

export const OmpConfigurationError = OmpConfigurationErrorImpl;
export type OmpConfigurationError = OmpConfigurationErrorImpl;
export const OmpRequestError = OmpRequestErrorImpl;
export type OmpRequestError = OmpRequestErrorImpl;
export const OmpProcessTerminationError = OmpProcessTerminationErrorImpl;
export type OmpProcessTerminationError = OmpProcessTerminationErrorImpl;
export const OmpWorkspaceCleanupError = OmpWorkspaceCleanupErrorImpl;
export type OmpWorkspaceCleanupError = OmpWorkspaceCleanupErrorImpl;
export const OmpWorkspaceBusyError = OmpWorkspaceBusyErrorImpl;
export type OmpWorkspaceBusyError = OmpWorkspaceBusyErrorImpl;

export const ompVerificationDigestFor = ompVerificationDigestForImpl;
export const validateOmpWayfinderTrackerArtifact =
  validateOmpWayfinderTrackerArtifactImpl;
export const captureOmpWayfinderTrackerArtifact = (
  input: Readonly<{
    trackerDirectory: string;
    repositoryId: string;
    runId: string;
  }>
): Promise<OmpWayfinderTrackerArtifact> =>
  captureOmpWayfinderTrackerArtifactImpl(input, openReadOnlyNoFollow);
export const decodeOmpImplementationArtifact =
  decodeOmpImplementationArtifactImpl;
export const applyOmpImplementationArtifact =
  applyOmpImplementationArtifactImpl;
export const isVerifierControlPath = isVerifierControlPathImpl;
export const trustedVerifierManifestFor = trustedVerifierManifestForImpl;
export const matchesTrustedVerifierManifest =
  matchesTrustedVerifierManifestImpl;
export const redactOmpOutput = redactOmpOutputImpl;
export const redactEffectiveOmpOutput = redactEffectiveOmpOutputImpl;
export const sanitizeOmpWayfinderTrackerArtifact =
  sanitizeOmpWayfinderTrackerArtifactImpl;
export const truncateOmpUtf8 = truncateOmpUtf8Impl;
export const dockerVerifierArgumentsFor = dockerVerifierArgumentsForImpl;
export const dockerCleanupBudgetFor = dockerCleanupBudgetForImpl;
export const runDockerVerifier = runDockerVerifierImpl;
export const createOmpCliAdapter = (
  options: OmpCliAdapterOptions
): OmpCliAdapter => createOmpCliAdapterImpl(options, openReadOnlyNoFollow);
