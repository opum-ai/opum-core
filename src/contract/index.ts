/**
 * The shared command-contract surface modules import from `@opum-ai/core` and
 * compile in (DEC-305 (2), DEC-330 D5). The seven OCORE-4 OPEN points are
 * resolved by DEC-333, so this is the frozen surface: output modes (§1), the
 * exit-code taxonomy 0-7 (§3), and the result/diagnostic envelopes and their
 * projectors (§2, §5). Presence detection is exported separately from the
 * library entry (`../index.ts`), per DEC-333 point 7.
 */
export * from "./exit-codes.js";
export * from "./envelope.js";
export * from "./output-mode.js";
