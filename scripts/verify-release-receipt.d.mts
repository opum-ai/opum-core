// Types for the release-side receipt check (OCORE-43).
export const RELEASE_PACKAGE: string;
export const RELEASE_REPOSITORY: string;
export const RELEASE_WORKFLOW_PATH: string;
export function releaseReceiptProblems(
  receipt: unknown,
  input?: { spec?: unknown; servedIntegrity?: unknown; candidateRunId?: unknown; stagingSha?: unknown },
): string[];
export function verifyReleaseReceipt(input: {
  receipt: unknown;
  spec?: unknown;
  candidateRunId?: unknown;
  stagingSha?: unknown;
  fetchJson?: (url: string) => Promise<unknown>;
}): Promise<{ code: number; problems: string[]; servedIntegrity: string | undefined }>;
