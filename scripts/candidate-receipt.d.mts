// Types for the pack-only candidate receipt (OCORE-40).
export interface CandidateTarball {
  name: string;
  version: string;
  filename: string;
  integrity: string;
}
export interface CandidateReceipt {
  repository: string;
  workflow: string;
  run_id: number;
  run_attempt: number;
  ref: string;
  sha: string;
  tarballs: CandidateTarball[];
}
export function sha512Integrity(bytes: Uint8Array | string): string;
export function candidateFilename(name: string, version: string): string;
export function buildCandidateReceipt(input: {
  repository?: unknown;
  workflow?: unknown;
  runId?: unknown;
  runAttempt?: unknown;
  ref?: unknown;
  sha?: unknown;
  name?: unknown;
  version?: unknown;
  tarball?: unknown;
  integrity?: unknown;
}): CandidateReceipt;
