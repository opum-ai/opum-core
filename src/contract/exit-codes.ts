/**
 * The shared exit-code taxonomy (opum-doc `docs/specs/opum-command-contract.md`
 * §3; DEC-305 (2)). Every module compiles this in so the same logical outcome
 * maps to the same exit code from every command.
 *
 * Codes 0-6 are identical in opum-context and opum-tasks and are the set built
 * here. Code 7 (`indeterminate`, a gate that looked and cannot judge) is OPEN
 * with opum-doc (OCORE-4 point 2) and is deliberately absent.
 *
 * `uncaught` shares the NUMBER 1 in both modules, but WHERE an uncaught failure
 * lives — a diagnostic `error_type` (opum-tasks) or a separate envelope
 * (opum-context) — is OPEN (point 3). Only the number is built here; the
 * envelope shape is not, and `DiagnosticErrorType` excludes it accordingly.
 */
export const exitCodes = {
  success: 0,
  uncaught: 1,
  usage: 2,
  notFound: 3,
  denied: 4,
  conflict: 5,
  validationOrDrift: 6,
} as const;

export type ExitCode = (typeof exitCodes)[keyof typeof exitCodes];
