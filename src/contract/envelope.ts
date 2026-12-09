/**
 * The result and diagnostic envelopes' common fields (opum-doc
 * `docs/specs/opum-command-contract.md` §2 and §5; DEC-305 (2)).
 *
 * The shapes here are the fields identical in opum-context and opum-tasks. The
 * OPEN points of OCORE-4 are deliberately not built yet:
 *
 * - No `contractVersion` in the success envelope (point 1; opum-tasks adds it,
 *   opum-context and the spec's frozen shape do not).
 * - `DiagnosticErrorType` excludes `uncaught` (point 3: its placement is open)
 *   and `indeterminate` (point 2: exit 7 is not built).
 * - No `input` field on the diagnostic envelope (point 4: its type is open).
 * - `schemaVersion` is the literal `1` and `kind` is a plain `string`: the
 *   per-kind schema version AND the dotted-kind template literal are both OPEN
 *   with opum-doc (point 5; opum-tasks types it `${string}.${string}`,
 *   opum-context types it `string`, so neither shape is settled here).
 *
 * `principal` is the last top-level key of BOTH envelopes (§2), so the
 * constructors below fix that order rather than relying on caller literals.
 */
import { exitCodes, type ExitCode } from "./exit-codes.js";

/** The classifiable failure types shared by both modules. */
export type DiagnosticErrorType =
  | "usage"
  | "not_found"
  | "denied"
  | "conflict"
  | "validation"
  | "drift";

/**
 * The success envelope's common fields (§2). `principal` is the last key and is
 * always emitted as `null` until identity is populated; omitting it is a
 * non-conformance, not a variant.
 */
export interface ResultEnvelope<TData extends object | readonly unknown[]> {
  readonly schemaVersion: 1;
  readonly kind: string;
  readonly data: TData;
  readonly principal: null;
}

/** The diagnostic (error) envelope's common fields (§5). `principal` is last. */
export interface DiagnosticEnvelope {
  readonly error_type: DiagnosticErrorType;
  readonly message: string;
  readonly hint?: string;
  readonly principal: null;
}

/** Wrap a command result in the success envelope, `principal` last. */
export function success<TData extends object | readonly unknown[]>(
  kind: string,
  data: TData,
): ResultEnvelope<TData> {
  // Key ORDER is contract: `principal` is the last top-level key (§2).
  return { schemaVersion: 1, kind, data, principal: null };
}

/** Build a diagnostic envelope, `principal` last and an empty hint omitted. */
export function diagnostic(
  errorType: DiagnosticErrorType,
  message: string,
  options: { readonly hint?: string } = {},
): DiagnosticEnvelope {
  const { hint } = options;
  return hint === undefined
    ? { error_type: errorType, message, principal: null }
    : { error_type: errorType, message, hint, principal: null };
}

/** The frozen `DiagnosticErrorType -> ExitCode` map (§3). */
const EXIT_CODE_FOR: Readonly<Record<DiagnosticErrorType, ExitCode>> =
  Object.freeze({
    usage: exitCodes.usage,
    not_found: exitCodes.notFound,
    denied: exitCodes.denied,
    conflict: exitCodes.conflict,
    validation: exitCodes.validationOrDrift,
    drift: exitCodes.validationOrDrift,
  });

/** Map a classifiable diagnostic type to its exit code (§3). */
export function exitCodeFor(errorType: DiagnosticErrorType): ExitCode {
  return EXIT_CODE_FOR[errorType];
}
