/**
 * The ONE presence-detection seam (OCORE-5; OCORE-4 point 7, ratified by DEC-333
 * point 7).
 *
 * Every PATH lookup, the legacy-alias fallback and the `opum-*` PATH scan live
 * here and nowhere else. `findExecutable` and `detectModulePresence` are the
 * public API modules consume; they are re-exported from `@opum-ai/core`'s index
 * (`../index.ts`). The rest of this file (the launcher dispatch, the PATH scan,
 * the Windows spawn planner) stays internal to Core.
 *
 * Presence is detected by an executable being on PATH and NEVER by comparing
 * versions (DEC-305 (5)). The environment is injectable, so every rule here is
 * testable off any real PATH.
 */
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { delimiter, join, win32 } from "node:path";

import { KNOWN_MODULES } from "../modules/known-modules.js";

/** The environment a lookup reads; injectable so tests never touch the real one. */
export interface PresenceEnv {
  readonly path?: string | undefined;
  readonly pathExt?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/** A command found on PATH. */
export interface ResolvedCommand {
  readonly command: string;
  readonly path: string;
}

/** A resolved command that records whether the legacy alias provided it. */
export interface DetectedCommand extends ResolvedCommand {
  readonly legacy: boolean;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

function isWindows(env: PresenceEnv): boolean {
  return (env.platform ?? process.platform) === "win32";
}

function pathDirectories(env: PresenceEnv): string[] {
  const raw = env.path ?? process.env.PATH ?? "";
  return raw.split(delimiter).filter((dir) => dir.length > 0);
}

/** Windows' PATHEXT extensions, in their order. */
function windowsExtensions(env: PresenceEnv): readonly string[] {
  const raw = env.pathExt ?? process.env.PATHEXT ?? DEFAULT_PATHEXT;
  return raw.split(";").filter((ext) => ext.length > 0);
}

/**
 * The suffixes to try for a command. On Windows only a PATHEXT name is a
 * command: npm writes a shell script without an extension beside each `.cmd`,
 * and Windows cannot start it (OCORE-74). The name as asked is tried only when
 * it already ends in one of the extensions. Elsewhere it is the only name.
 */
function commandSuffixes(command: string, env: PresenceEnv): readonly string[] {
  if (!isWindows(env)) return [""];
  const extensions = windowsExtensions(env);
  return matchingExtension(command, extensions) === undefined
    ? extensions
    : ["", ...extensions];
}

function matchingExtension(
  name: string,
  extensions: readonly string[],
): string | undefined {
  const upper = name.toUpperCase();
  return extensions.find((ext) => upper.endsWith(ext.toUpperCase()));
}

function isExecutableFile(candidate: string, windows: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    // X_OK is meaningless on Windows, where every file is "runnable" by the OS
    // if it is on PATH and has a recognised extension.
    if (!windows) accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find one command on PATH without running it. `null` when it is not there. */
export function findExecutable(command: string, env: PresenceEnv = {}): string | null {
  const windows = isWindows(env);
  const suffixes = commandSuffixes(command, env);
  for (const dir of pathDirectories(env)) {
    for (const ext of suffixes) {
      const candidate = join(dir, command + ext);
      if (isExecutableFile(candidate, windows)) return candidate;
    }
  }
  return null;
}

/**
 * The launcher's strict dispatch lookup: the `opum-<name>` command only, never
 * a legacy exec (OCORE-5 AC2: the launcher never runs a command that is not
 * prefixed `opum-`).
 */
export function resolveLauncherCommand(
  name: string,
  env: PresenceEnv = {},
): ResolvedCommand | null {
  const known = KNOWN_MODULES.find((module) => module.id === name);
  const command = known ? known.command : `opum-${name}`;
  const path = findExecutable(command, env);
  return path ? { command, path } : null;
}

/**
 * Presence detection with the legacy-alias fallback (OCORE-4 AC3): the new
 * command first, the pre-rebrand command second (`opum-tasks` then `quest`,
 * `opum-context` then `lore`). This is the point-7 module API (DEC-333 point 7),
 * fed by {@link KNOWN_MODULES}: a PATH lookup only, no version comparison. It
 * DETECTS and does not run anything; a module that adopts it keeps any
 * pair-version check it already has.
 */
export function detectModulePresence(
  name: string,
  env: PresenceEnv = {},
): DetectedCommand | null {
  const known = KNOWN_MODULES.find((module) => module.id === name);
  const primary = known ? known.command : `opum-${name}`;
  const candidates = known?.legacyCommand
    ? [primary, known.legacyCommand]
    : [primary];
  for (const command of candidates) {
    const path = findExecutable(command, env);
    if (path) return { command, path, legacy: command !== primary };
  }
  return null;
}

/** Every `opum-*` executable on PATH, deduplicated by command name, sorted. */
export function listOpumCommandsOnPath(
  env: PresenceEnv = {},
): readonly ResolvedCommand[] {
  const windows = isWindows(env);
  const extensions = windows ? windowsExtensions(env) : [];
  const byCommand = new Map<string, string>();
  for (const dir of pathDirectories(env)) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const command = windows ? stripExtension(entry, extensions) : entry;
      if (command === null || !command.startsWith("opum-") || byCommand.has(command))
        continue;
      const candidate = join(dir, entry);
      if (isExecutableFile(candidate, windows)) byCommand.set(command, candidate);
    }
  }
  return [...byCommand.entries()]
    .map(([command, path]) => ({ command, path }))
    .sort((a, b) => a.command.localeCompare(b.command));
}

/** The command a Windows file name provides, or null when it is not a command. */
function stripExtension(entry: string, extensions: readonly string[]): string | null {
  const ext = matchingExtension(entry, extensions);
  return ext === undefined ? null : entry.slice(0, entry.length - ext.length);
}

// ---------------------------------------------------------------------------
// Spawn planning (OCORE-5 condition (b), the Windows command-injection fix).
//
// This lives beside presence detection in the ONE seam on purpose: deciding
// how a resolved command is started on Windows is the same class of
// platform-dependent lookup. The launcher never sets `shell: true`.
// ---------------------------------------------------------------------------

/**
 * How the launcher will start one resolved command, already resolved for the
 * platform. On POSIX this is the command itself. On Windows it is one of three
 * shapes, in this order of preference:
 *
 * 1. an npm `.cmd` shim is resolved to the JS entry it wraps and run as
 *    `node <entry> <args...>` with no shell, so no cmd.exe ever sees an
 *    argument (this is the common npm-install case);
 * 2. a `.cmd`/`.bat` that cannot be resolved to a JS entry is run through
 *    cmd.exe with every argument escaped by cross-spawn's algorithm;
 * 3. an `.exe`/`.com` runs directly.
 */
export interface LaunchPlan {
  readonly file: string;
  readonly argv: readonly string[];
  /** True when `argv` is an already-escaped cmd.exe command line. */
  readonly windowsVerbatimArguments?: boolean;
}

/** cmd.exe metacharacters cross-spawn caret-escapes (v7.0.6 lib/util/escape.js). */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Parse an npm/cmd-shim `.cmd` body for the JS entry it wraps (condition (b),
 * option (a)). Returns the entry path normalized for Windows, or `null` when
 * the body is not a recognizable node shim. Existence is NOT checked here;
 * {@link planLaunch} checks it and falls back when the entry is missing.
 *
 * Recognizes the modern cmd-shim invocation
 *   ... "%_prog%"  "%~dp0\..\pkg\cli.js" %*
 * and the older
 *   "%~dp0\node.exe"  "%~dp0\..\pkg\cli.js" %*   /   node  "%~dp0\..\pkg\cli.js" %*
 * The `%~dp0` token is the shim's own directory; it is replaced and the result
 * normalized with win32 path rules regardless of the host running this code.
 */
export function parseNpmShimEntry(shimPath: string, body: string): string | null {
  if (!/\bnode(?:\.exe)?\b/i.test(body)) return null;
  const match = /"((?:%~dp0)[^"\r\n]+?\.(?:c?js|mjs))"\s+%\*/i.exec(body);
  const reference = match?.[1];
  if (reference === undefined) return null;
  const shimDir = win32.dirname(shimPath);
  return win32.normalize(reference.replace(/%~dp0/g, `${shimDir}\\`));
}

function escapeCommandToken(token: string): string {
  return win32.normalize(token).replace(CMD_META, "^$1");
}

function escapeArgumentToken(value: string, doubleEscape: boolean): string {
  // cross-spawn's escapeArgument (v7.0.6): C-runtime backslash/quote rules
  // (qntm.org/cmd onward), quote, then caret-escape cmd metacharacters.
  let arg = `${value}`;
  arg = arg.replace(/(?=(\\+?)?)\1"/g, "$1$1\\\"");
  arg = arg.replace(/(?=(\\+?)?)\1$/, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(CMD_META, "^$1");
  // A batch target re-parses its arguments (`%*`), so the caret escapes are
  // consumed once more: double them (cross-spawn's node_modules/.bin rule).
  if (doubleEscape) arg = arg.replace(CMD_META, "^$1");
  return arg;
}

/**
 * Build the cmd.exe command line for a `.cmd`/`.bat` that could not be
 * resolved to a JS entry (condition (b), option (b)). This is cross-spawn
 * v7.0.6's exact escape (lib/util/escape.js + lib/parse.js): caret-escape the
 * command, then quote-and-caret-escape every argument, doubly for a batch
 * target. The caller runs the result through `cmd.exe /d /s /c "<line>"` with
 * `windowsVerbatimArguments`, so nothing is re-quoted afterwards.
 */
export function escapeForCmdShim(file: string, args: readonly string[]): string {
  const doubleEscape = /\.(?:bat|cmd)$/i.test(file);
  const tokens = [
    escapeCommandToken(file),
    ...args.map((arg) => escapeArgumentToken(arg, doubleEscape)),
  ];
  return tokens.join(" ");
}

/** The environment {@link planLaunch} reads: presence env plus the shell/node it may use. */
export interface LaunchEnv extends PresenceEnv {
  /** cmd.exe to use for the fallback; defaults to ComSpec then System32. */
  readonly comspec?: string | undefined;
  /** Windows directory root for the absolute cmd.exe default. */
  readonly systemRoot?: string | undefined;
  /** Node binary for a resolved shim; defaults to the running node. */
  readonly execPath?: string | undefined;
}

/** The environment that decides which cmd.exe the fallback runs. */
export interface CmdEnv {
  readonly comspec?: string | undefined;
  readonly systemRoot?: string | undefined;
  readonly windir?: string | undefined;
}

/**
 * The cmd.exe to run for the escaping fallback. Prefers an explicit ComSpec,
 * otherwise the absolute `<SystemRoot>\System32\cmd.exe`. It NEVER returns a
 * bare `cmd.exe`: Windows process search resolves that against the current
 * directory, so a checked-out repository could plant one (OCORE-13, from
 * opum-doc's review of opum-ai/opum-core#8).
 */
export function resolveComspec(env: CmdEnv = {}): string {
  if (env.comspec) return env.comspec;
  const root = env.systemRoot || env.windir || "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

/**
 * Plan how to start one resolved command on this platform (see
 * {@link LaunchPlan}). Pure apart from reading the shim file and checking the
 * wrapped entry exists, both of which decide between options (a) and (b).
 */
export function planLaunch(
  commandPath: string,
  args: readonly string[],
  env: LaunchEnv = {},
): LaunchPlan {
  const passthrough = { file: commandPath, argv: [...args] } as const;
  if (!isWindows(env)) return passthrough;
  if (!/\.(?:cmd|bat)$/i.test(commandPath)) return passthrough;

  const entry = readShimEntry(commandPath);
  if (entry !== null && existsSync(entry))
    return { file: env.execPath ?? process.execPath, argv: [entry, ...args] };

  const comspec = resolveComspec({
    comspec: env.comspec ?? process.env.ComSpec,
    systemRoot: env.systemRoot ?? process.env.SystemRoot,
    windir: process.env.windir,
  });
  return {
    file: comspec,
    argv: ["/d", "/s", "/c", `"${escapeForCmdShim(commandPath, args)}"`],
    windowsVerbatimArguments: true,
  };
}

function readShimEntry(shimPath: string): string | null {
  try {
    return parseNpmShimEntry(shimPath, readFileSync(shimPath, "utf8"));
  } catch {
    return null;
  }
}
