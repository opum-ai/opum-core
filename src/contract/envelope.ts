/**
 * The result and diagnostic envelopes (opum-doc
 * `docs/specs/opum-command-contract.md` §2, §3 and §5; DEC-305 (2), DEC-333).
 *
 * Every behaviour below traces to the spec text, cited by section:
 * - Field sets and order: the success envelope is §2's `{ schemaVersion, kind,
 *   data, principal }`, the error envelope is §5's
 *   `{ error_type, message, hint?, input?, principal }`, and `principal` is the
 *   last top-level key of BOTH (§2, "Position: the last top-level key").
 * - Extension mechanism (DEC-333 point 1, §2 versioning policy): `success`
 *   carries extra top-level keys, but never lets one shadow a contract key, so
 *   `principal` stays last and Core still emits exactly §2's four fields when
 *   no extension is passed. Core owns no `contractVersion`; a module that ships
 *   one (opum-tasks, from `quest` 0.7.0) adds it through this mechanism.
 * - Per-kind schema versions (DEC-333 point 5): an optional override map with a
 *   default of 1; `kind` stays typed `string` and Core keeps §2's runtime rule
 *   that `kind` is a non-empty string and `data` an object or array.
 * - Diagnostics (DEC-333 points 3 and 4, §5): a typed failure is the
 *   {@link OpumError} value projected by {@link toErrorEnvelope}; a non-OpumError
 *   throw is the separate {@link UncaughtEnvelope} projected by
 *   {@link toUncaughtEnvelope}.
 */
import { exitCodes, type ExitCode } from "./exit-codes.js";

/** The classifiable failure types (§3). `indeterminate` is code 7; `uncaught` is not a member. */
export type DiagnosticErrorType =
  | "usage"
  | "not_found"
  | "denied"
  | "conflict"
  | "validation"
  | "drift"
  | "indeterminate";

/**
 * The success envelope (§2). `principal` is the last key and is always emitted
 * as `null` until identity is populated; omitting it is a non-conformance, not
 * a variant. `schemaVersion` defaults to 1 and can be overridden per kind.
 */
export interface ResultEnvelope<TData extends object | readonly unknown[]> {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly data: TData;
  readonly principal: null;
}

/**
 * The diagnostic (error) envelope (§5). Field order is
 * `error_type, message, hint?, input?, principal`; `principal` is last.
 */
export interface DiagnosticEnvelope {
  readonly error_type: DiagnosticErrorType;
  readonly message: string;
  readonly hint?: string;
  readonly input?: unknown;
  readonly principal: null;
}

/**
 * The uncaught (bug) envelope (§5), separate from {@link DiagnosticEnvelope} and
 * outside {@link DiagnosticErrorType}: `{ error_type: "uncaught", message,
 * principal }`, no `hint`/`input`, mapped to exit 1.
 */
export interface UncaughtEnvelope {
  readonly error_type: "uncaught";
  readonly message: string;
  readonly principal: null;
}

/** Options for {@link success}: the per-kind schemaVersion override map and wire extensions. */
export interface SuccessOptions {
  /** Point 5: a `kind -> schemaVersion` override; a kind absent from the map is 1. */
  readonly schemaVersions?: Readonly<Record<string, number>>;
  /** Point 1: extra top-level keys carried on the wire; may not shadow a contract key. */
  readonly extensions?: Readonly<Record<string, unknown>>;
}

/** The four contract keys no extension may shadow (§2; DEC-333 point 1). */
const CONTRACT_KEYS: readonly string[] = [
  "schemaVersion",
  "kind",
  "data",
  "principal",
];

/** §2's runtime rule: `kind` is a non-empty string and `data` an object or array. */
function assertContractFields(kind: string, data: unknown): void {
  if (typeof kind !== "string" || kind.length === 0)
    throw new Error(
      `envelope kind must be a non-empty string, got ${JSON.stringify(kind)} (§2; DEC-333 point 5)`,
    );
  if (typeof data !== "object" || data === null)
    throw new Error("envelope data must be an object or array (§2)");
}

/**
 * Wrap a command result in the success envelope (§2), `principal` last and
 * `schemaVersion` defaulting to 1. `options.extensions` add extra top-level
 * keys (DEC-333 point 1) but may not shadow a contract key, so `principal`
 * stays the last key and the four spec fields stay fixed.
 */
export function success<TData extends object | readonly unknown[]>(
  kind: string,
  data: TData,
  options: SuccessOptions = {},
): ResultEnvelope<TData> {
  assertContractFields(kind, data);
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options.extensions ?? {})) {
    if (CONTRACT_KEYS.includes(key))
      throw new Error(
        `envelope extension may not shadow the contract key '${key}' (§2; DEC-333 point 1)`,
      );
    extra[key] = value;
  }
  const schemaVersion = options.schemaVersions?.[kind] ?? 1;
  // Key ORDER is contract: `principal` is the last top-level key (§2).
  return { schemaVersion, kind, data, ...extra, principal: null };
}

/** Options carried by an {@link OpumError}. */
export interface OpumErrorOptions {
  readonly hint?: string;
  readonly input?: unknown;
}

/**
 * A typed, classifiable failure — a value, not an ad-hoc string (§5). Project it
 * onto the error envelope with {@link toErrorEnvelope}. `uncaught` is not a
 * member of {@link DiagnosticErrorType}: a bug is thrown, not classified.
 */
export class OpumError extends Error {
  readonly type: DiagnosticErrorType;
  readonly hint?: string;
  readonly input?: unknown;

  constructor(
    type: DiagnosticErrorType,
    message: string,
    options: OpumErrorOptions = {},
  ) {
    super(message);
    this.name = "OpumError";
    this.type = type;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.input !== undefined) this.input = options.input;
  }
}

/**
 * Collapse any run of line breaks to a single space and trim, so a value renders
 * on one line. §5's projector "single-lines `message`/`hint`".
 */
function singleLine(value: string): string {
  return value.replace(/\s*\r?\n\s*/g, " ").trim();
}

/**
 * True for a value the projector may put in `input`: §5 includes `input` "only
 * when it is a non-null, non-array object" (DEC-333 point 4).
 */
function isProjectableInput(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Project an {@link OpumError} onto the diagnostic envelope (§5). Field order
 * `error_type, message, hint?, input?, principal`; `message` and `hint` are
 * single-lined; an empty `hint` is omitted; `input` appears only for a non-null,
 * non-array object; `principal` is last (§2). All per §5 / DEC-333 points 1, 4.
 */
export function toErrorEnvelope(error: OpumError): DiagnosticEnvelope {
  const message = singleLine(error.message);
  const hint = error.hint === undefined ? undefined : singleLine(error.hint);
  return {
    error_type: error.type,
    message,
    ...(hint !== undefined && hint !== "" ? { hint } : {}),
    ...(isProjectableInput(error.input) ? { input: error.input } : {}),
    principal: null,
  };
}

/** The message a non-{@link OpumError} throw contributes to the uncaught envelope (§5). */
function uncaughtMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Project any non-{@link OpumError} throw onto the uncaught envelope (§5):
 * `{ error_type: "uncaught", message, principal }`, no `hint`/`input`, mapped to
 * exit 1.
 *
 * NOTE ON SCOPE: §5 pins the envelope's shape and that it carries no
 * hint/input, but it does NOT pin how `message` is derived from an arbitrary
 * thrown value, nor whether it is single-lined. Two producer choices, both
 * flagged to the lead for opum-doc to confirm before the 15 Dec freeze rather
 * than invented silently: (1) the value is `Error.message`, else `String(throw)`;
 * (2) it is single-lined exactly as {@link toErrorEnvelope} single-lines
 * message/hint, so a multi-line crash cannot break plain-mode one-line output.
 */
export function toUncaughtEnvelope(error: unknown): UncaughtEnvelope {
  return {
    error_type: "uncaught",
    message: singleLine(uncaughtMessage(error)),
    principal: null,
  };
}

/** The frozen `DiagnosticErrorType -> ExitCode` map (§3), `Object.freeze`d. */
const EXIT_CODE_FOR: Readonly<Record<DiagnosticErrorType, ExitCode>> =
  Object.freeze({
    usage: exitCodes.usage,
    not_found: exitCodes.notFound,
    denied: exitCodes.denied,
    conflict: exitCodes.conflict,
    validation: exitCodes.validationOrDrift,
    drift: exitCodes.validationOrDrift,
    indeterminate: exitCodes.indeterminate,
  });

/** Map a classifiable diagnostic type to its exit code (§3). */
export function exitCodeFor(errorType: DiagnosticErrorType): ExitCode {
  return EXIT_CODE_FOR[errorType];
}
