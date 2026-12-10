/**
 * The shared library's public entry. Modules take a caret range of
 * `@opum-ai/core` and compile the command-contract surface in (DEC-305 (2)).
 * The contract slice — output modes, the exit-code taxonomy, the envelopes and
 * their diagnostics — is exported from `./contract`. Presence detection
 * (`findExecutable`, `detectModulePresence`) is the ratified point-7 API,
 * exported from `./launcher/presence` (DEC-333 point 7).
 */
export { main, packageVersion } from "./cli.js";
export type { CliIo } from "./cli.js";
export * from "./contract/index.js";
export { findExecutable, detectModulePresence } from "./launcher/presence.js";
export type { PresenceEnv, DetectedCommand } from "./launcher/presence.js";
