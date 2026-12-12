// Types for the release-verify declaration cross-check (OCORE-43).
export const CANDIDATE_STAGE_STEP_NAME: string;
export const PACKAGE_JOB_NAME: string;
export function declarationProblems(
  jobs: unknown,
  input?: { candidateRunId?: unknown },
): { problems: string[]; declared: boolean };
