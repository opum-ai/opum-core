/**
 * The shared command-contract surface OCORE-4 builds. Modules import these from
 * `@opum-ai/core` and compile them in (DEC-305 (2), DEC-330 D5). Only the parts
 * identical in opum-context and opum-tasks are here; the OPEN points of OCORE-4
 * and presence detection land after opum-doc rules.
 */
export * from "./exit-codes.js";
export * from "./envelope.js";
export * from "./output-mode.js";
