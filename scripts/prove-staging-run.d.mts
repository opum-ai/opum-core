// Types for the staging-run proof (OCORE-19, OCORE-45).
export const RELEASE_WORKFLOW_PATH: string;
export const PUBLISH_JOB_NAME: string;
export function publishJobProblems(jobs: unknown): string[];
export function stagingRunProblems(run: unknown, expectations?: { runId?: unknown; repository?: unknown; jobs?: unknown }): string[];
