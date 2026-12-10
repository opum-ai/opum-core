/**
 * Output-mode resolution (opum-doc `docs/specs/opum-command-contract.md` §1;
 * DEC-305 (2), DEC-333 point 6). The mode is resolved once, up front, so a
 * single invocation never emits a mixed stream.
 *
 * The precedence is undisputed and identical in both modules: `--json` wins
 * over everything, else `--plain` OR a non-TTY stdout selects plain, else
 * pretty. `isTTY` being falsy (piped/redirected) auto-selects plain with no
 * flag required.
 *
 * Names are the spec-cited ones (DEC-333 point 6): `OutputMode`, `resolveMode`,
 * `ModeInputs` and `isTTY` (§1 cites the resolver `resolveMode()` and its typed
 * inputs). The provisional `selectOutputMode`/`OutputModeFlags`/`stdoutIsTty`
 * from OCORE-4 part 1 are renamed here before the 15 Dec freeze.
 */
export type OutputMode = "json" | "plain" | "pretty";

export interface ModeInputs {
  readonly json?: boolean;
  readonly plain?: boolean;
  /** Whether stdout is a TTY. Falsy (piped/redirected) auto-selects plain. */
  readonly isTTY: boolean;
}

/** Resolve the output mode with the locked precedence `json > plain > pretty` (§1). */
export function resolveMode(input: ModeInputs): OutputMode {
  if (input.json) return "json";
  if (input.plain || !input.isTTY) return "plain";
  return "pretty";
}
