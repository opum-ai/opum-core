// Types for the release-from-candidate stage path (OCORE-43).
export const CANDIDATE_WORKFLOW_PATH: string;
export const QUALIFYING_VERSION: string;
export interface CandidateStagingInput {
  tarball?: unknown;
  repository?: unknown;
  runId?: unknown;
  sha?: unknown;
  version?: unknown;
}
export function sha512Integrity(bytes: Uint8Array | string): string;
export function candidateStagingProblems(receipt: unknown, input?: CandidateStagingInput): string[];
export function candidateRunProblems(
  run: unknown,
  input?: { repository?: unknown; receipt?: unknown },
): string[];
export function candidateShaProblems(candidateSha: unknown, stagingSha: unknown): string[];
export function reachableProblems(
  sha: unknown,
  ref: unknown,
  run?: (sha: string, ref: string) => unknown,
): string[];
