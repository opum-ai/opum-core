/**
 * The shared exit-code taxonomy (opum-doc `docs/specs/opum-command-contract.md`
 * §3; DEC-305 (2), DEC-333 point 2). Every module compiles this in so the same
 * logical outcome maps to the same exit code from every command.
 *
 * Codes 0-7 are the spec's full table (§3, `indeterminate` added by the
 * 2026-10-06 amendment, ODOC-447 / DEC-167). `indeterminate` (7) is a gate that
 * looked and cannot judge; it is never folded into success (0) or
 * validation/drift (6). `uncaught` shares the number 1 but is NOT a classifiable
 * `error_type` — it lives in its own `UncaughtEnvelope` (point 3), so it is a
 * number here and not a member of `DiagnosticErrorType` (see `envelope.ts`).
 */
export const exitCodes = {
  success: 0,
  uncaught: 1,
  usage: 2,
  notFound: 3,
  denied: 4,
  conflict: 5,
  validationOrDrift: 6,
  indeterminate: 7,
} as const;

export type ExitCode = (typeof exitCodes)[keyof typeof exitCodes];
