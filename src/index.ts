/**
 * The shared library's public entry. OCORE-4 replaces this pass-through with
 * the command-contract surface (envelope, exit codes, output modes, presence
 * detection) that modules compile in.
 */
export { main, packageVersion } from "./cli.js";
export type { CliIo } from "./cli.js";
