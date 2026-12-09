/**
 * The shared library's public entry. Modules take a caret range of
 * `@opum-ai/core` and compile the command-contract surface in (DEC-305 (2)).
 * The undisputed slice — output modes, exit codes 0-6, the envelopes' common
 * fields — is exported from `./contract`; the OPEN points of OCORE-4 and
 * presence detection are not built yet.
 */
export { main, packageVersion } from "./cli.js";
export type { CliIo } from "./cli.js";
export * from "./contract/index.js";
