// Types for the which-run proof (OCORE-17, DEC-331 (a4)(i)).
export interface Expectations {
  path?: string;
  events?: readonly string[];
  headRepository?: string;
  headSha?: string;
}
export function runProofProblems(run: unknown, expectations?: Expectations): string[];
export function selectRun(
  runs: unknown,
  expectations?: Expectations,
): { chosen: Record<string, unknown> | null; rejected: string[]; problems: string[] };
