/**
 * Output-mode resolution (opum-doc `docs/specs/opum-command-contract.md` §1;
 * DEC-305 (2)). The mode is resolved once, up front, so a single invocation
 * never emits a mixed stream.
 *
 * The precedence is undisputed and identical in both modules: `--json` wins
 * over everything, else `--plain` OR a non-TTY stdout selects plain, else
 * pretty. `stdoutIsTty` being falsy (piped/redirected) auto-selects plain with
 * no flag required.
 *
 * The function NAME (`selectOutputMode`) matches opum-tasks and is PROVISIONAL
 * (OPEN point 6: `resolveMode` vs `selectOutputMode`). If opum-doc rules the
 * other name, this is a one-symbol rename before the 15 Dec API freeze. The
 * input field name (`stdoutIsTty`) likewise follows opum-tasks.
 */
export type OutputMode = "json" | "plain" | "pretty";

export interface OutputModeFlags {
  readonly json?: boolean;
  readonly plain?: boolean;
  /** Whether stdout is a TTY. Falsy (piped/redirected) auto-selects plain. */
  readonly stdoutIsTty: boolean;
}

/** Resolve the output mode with the locked precedence `json > plain > pretty`. */
export function selectOutputMode(flags: OutputModeFlags): OutputMode {
  if (flags.json) return "json";
  if (flags.plain || !flags.stdoutIsTty) return "plain";
  return "pretty";
}
