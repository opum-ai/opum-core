// Types for the pack-only candidate receipt (OCORE-40).
export interface CandidateTarball {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  attestation_id: string;
}
export interface CandidateReceipt {
  repository: string;
  workflow: string;
  run_id: number;
  run_attempt: number;
  ref: string;
  sha: string;
  rc: number;
  tarballs: CandidateTarball[];
}
export function sha512Integrity(bytes: Uint8Array | string): string;
export function candidateFilename(name: string, version: string): string;
/** The workflow FILE PATH derived from GITHUB_WORKFLOW_REF, or a throw. */
export function workflowPathFromRef(repository: unknown, workflowRef: unknown): string;
export function buildCandidateReceipt(input: {
  repository?: unknown;
  workflowRef?: unknown;
  runId?: unknown;
  runAttempt?: unknown;
  ref?: unknown;
  sha?: unknown;
  name?: unknown;
  version?: unknown;
  tarball?: unknown;
  integrity?: unknown;
  attestationId?: unknown;
  rc?: unknown;
}): CandidateReceipt;
