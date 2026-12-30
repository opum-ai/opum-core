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
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";

import { KNOWN_MODULES } from "../modules/known-modules.js";
import {
  allowedFolders,
  lookupFile,
  mayStartFile,
  partnerProgram,
  startProgram,
  type Lookup,
  type LookupEnv,
} from "./start-program.js";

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

/**
 * The files a command file names: absolute, relative, or with `%~dp0`, `%dp0%`
 * or `%cd%`. A plain word and a name with another variable are not read.
 */
function namedFiles(file: string, startFolder: string): readonly string[] {
  if (!/\.(?:cmd|bat)$/i.test(file)) return [];
  const entry = resolveShimEntry(file);
  const found = entry === null ? [] : [entry];
  let body = "";
  try {
    body = readFileSync(file, "utf8");
  } catch {
    // The file itself decides.
  }
  for (const [word] of body.matchAll(/(?:"[^"\r\n]*"|[^\s"&|()<>,;=])+/g)) {
    const plain = word.replace(/"/g, "").replace(/^@?(?:\w+=)?/, "");
    const name = plain.replace(/^%cd%/i, ".");
    const below = name.replace(/^%(?:~dp0|dp0%)[\\/]*/i, "");
    if (below.includes("%") || !/[.\\/]/.test(name)) continue;
    const from = below === name ? startFolder : dirname(file);
    const path = resolve(from, below.split("\\").join(sep));
    for (const extension of ["", ".exe", ".cmd", ".bat", ".js"])
      if (isFile(path + extension)) found.push(path + extension);
  }
  return found;
}

function lookupCommand(command: string, env: LookupEnv): Lookup {
  const names = commandSuffixes(command, env).map((ext) => command + ext);
  const windows = isWindows(env);
  return lookupFile(names, (file) => isExecutableFile(file, windows), namedFiles, env);
}

/** Find one command on PATH without running it. `null` when it is not there. */
export function findExecutable(command: string, env: PresenceEnv = {}): string | null {
  return lookupCommand(command, env).path;
}

/** The text for a command that is on PATH and may not start, or null. */
export function refusedCommand(command: string, env: LookupEnv = {}): string | null {
  const { refusedIn } = lookupCommand(command, env);
  if (refusedIn === null) return null;
  const known = KNOWN_MODULES.find((module) => module.command === command);
  const next = known
    ? `install it globally with npm install -g --no-force ${known.packageName}, or run it with npx ${known.packageName}.`
    : `install ${command} globally.`;
  return `${command} was found only in ${refusedIn}, and Opum doesn't start programs from there; ${next}`;
}

/** {@link findExecutable}, after the partner package of a project install. */
export function findModuleCommand(command: string, env: LookupEnv = {}): string | null {
  return partnerProgram(command, env) ?? findExecutable(command, env);
}

/**
 * The launcher's strict dispatch lookup: the `opum-<name>` command only, never
 * a legacy exec (OCORE-5 AC2: the launcher never runs a command that is not
 * prefixed `opum-`).
 */
export function resolveLauncherCommand(
  name: string,
  env: LookupEnv = {},
): ResolvedCommand | null {
  const known = KNOWN_MODULES.find((module) => module.id === name);
  const command = known ? known.command : `opum-${name}`;
  const path = findModuleCommand(command, env);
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
    const path = findModuleCommand(command, env);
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
  for (const dir of allowedFolders(env)) {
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
      if (!isExecutableFile(candidate, windows)) continue;
      if (mayStartFile(candidate, namedFiles, env)) byCommand.set(command, candidate);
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
 * 1. an npm `.cmd` shim (cmd-shim's, or a Node installation's `npm.cmd` and
 *    `npx.cmd`) is resolved to the JS entry it wraps and run as
 *    `node <entry> <args...>` with no shell, so no cmd.exe ever sees an
 *    argument (this is the common npm-install case);
 * 2. a `.cmd`/`.bat` that cannot be resolved to a JS entry is run through
 *    cmd.exe ONLY when every argument is made of {@link CMD_SAFE_ARGUMENT}'s
 *    characters; with any other argument nothing is started and
 *    {@link LaunchRefusedError} is thrown, because no escaping is trusted to
 *    carry free text through cmd.exe and a batch file unchanged;
 * 3. an `.exe`/`.com` runs directly, and so does the `.exe` that a cmd-shim file
 *    of exactly the known form names. In a folder with `&`, which cmd.exe can't
 *    be trusted with, any other command file that would need cmd.exe is refused.
 */
export interface LaunchPlan {
  readonly file: string;
  readonly argv: readonly string[];
  /** True when `argv` is an already-escaped cmd.exe command line. */
  readonly windowsVerbatimArguments?: boolean;
}

/** cmd.exe metacharacters cross-spawn caret-escapes (v7.0.6 lib/util/escape.js). */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** The only arguments that may reach cmd.exe: none of them means anything to it. */
const CMD_SAFE_ARGUMENT = /^[A-Za-z0-9@._\/:=+-]+$/;

/** What to do when the folder Core was started in is what stops a start. */
export const RUN_ELSEWHERE =
  "Run the command again from another folder, for example your home folder.";

/** Thrown by {@link planLaunch} when it starts nothing. */
export class LaunchRefusedError extends Error {
  constructor(commandPath: string, reason?: string) {
    super(
      reason === undefined
        ? `cannot start ${commandPath} safely with these arguments: Core found no Node program in that command file, so only cmd.exe could run it, and cmd.exe may change these arguments or run them as commands. Nothing was run.`
        : `cannot start ${commandPath}: ${reason}. Nothing was run.`,
    );
    this.name = "LaunchRefusedError";
  }
}

/**
 * The entry a shim names, relative to the shim's folder, or null. The folder is
 * written `%dp0%` (cmd-shim since npm 7) or `%~dp0`, with or without a
 * backslash after it. The entry is a `.js`, `.cjs` or `.mjs` file, or a file
 * without an extension (a `bin` script that only has a `#!` line).
 */
function shimEntryReference(body: string): string | null {
  if (!/\bnode(?:\.exe)?\b/i.test(body)) return null;
  const match =
    /"%(?:~dp0|dp0%)\\?((?:[^"\r\n%]*\\)?(?:[^"\r\n%\\]+\.(?:c?js|mjs)|[^"\r\n%\\.]+))"[ \t]+%\*/i.exec(
      body,
    );
  return match?.[1] ?? null;
}

/**
 * Parse an npm/cmd-shim `.cmd` body for the JS entry it wraps (condition (b),
 * option (a)). Returns the entry path normalized with win32 rules, or `null`
 * when the body is not a recognizable node shim. Existence and containment are
 * NOT checked here; {@link planLaunch} checks them.
 *
 * Recognizes cmd-shim's invocation
 *   ... "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
 * and the older
 *   "%~dp0\node.exe"  "%~dp0\..\pkg\cli.js" %*   /   node  "%~dp0\..\pkg\cli.js" %*
 */
export function parseNpmShimEntry(shimPath: string, body: string): string | null {
  const reference = shimEntryReference(body);
  return reference === null
    ? null
    : win32.join(win32.dirname(shimPath), reference);
}

/**
 * The JS file to start in place of a command file, or null. It must be a file
 * below the shim's folder or that folder's parent (a local `.bin` shim points
 * one level up). Paths are the host's, so this also works on a POSIX host that
 * injects `platform: "win32"`.
 */
function resolveShimEntry(shimPath: string): string | null {
  const shimDir = dirname(shimPath);
  // A Node installation's npm.cmd and npx.cmd name their entry through
  // variables, so it is taken from where npm keeps it.
  const npmTool = /^(npm|npx)\.cmd$/i.exec(basename(shimPath))?.[1];
  if (npmTool !== undefined) {
    const cli = join(
      shimDir,
      "node_modules",
      "npm",
      "bin",
      `${npmTool.toLowerCase()}-cli.js`,
    );
    if (isFile(cli)) return cli;
  }

  let reference: string | null;
  try {
    reference = shimEntryReference(readFileSync(shimPath, "utf8"));
  } catch {
    return null;
  }
  if (reference === null) return null;
  return namedByShim(shimDir, reference);
}

/** The file a shim names, if it is below the shim's folder or that folder's parent. */
function namedByShim(shimDir: string, reference: string): string | null {
  const entry = join(shimDir, ...reference.split("\\"));
  const below = relative(dirname(shimDir), entry);
  if (below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below))
    return null;
  return isFile(entry) ? entry : null;
}

/** The whole of the file cmd-shim writes for a program it starts itself. */
const EXE_SHIM =
  /^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT \/b\n:start\nSETLOCAL\nCALL :find_dp0\n"%dp0%\\([^"\n%]+\.exe)"[ \t]+%\*\n?$/i;

/** The `.exe` to start in place of such a command file, or null. */
function resolveShimExe(shimPath: string): string | null {
  try {
    const body = readFileSync(shimPath, "utf8").replace(/\r\n/g, "\n");
    const reference = EXE_SHIM.exec(body)?.[1];
    return reference === undefined ? null : namedByShim(dirname(shimPath), reference);
  } catch {
    return null;
  }
}

/** What npm answered for each `npm.cmd` or `npx.cmd` in this run; empty for none. */
const npmPrefixes = new Map<string, string>();

/** Why nothing is started when npm's global folder lies inside the project. */
export function globalFolderInProject(folder: string): string {
  return `npm's global folder lies inside the project folder you are in:\n  ${folder}\n${RUN_ELSEWHERE}`;
}

/** The global folder as npm names it, or an empty string. Asked once per run. */
function npmPrefix(shimPath: string, bin: string, env: LaunchEnv): string {
  const known = npmPrefixes.get(shimPath);
  if (known !== undefined) return known;
  const script = join(bin, "npm-prefix.js");
  // In the shim's folder: in a project, npm would take `prefix` from its .npmrc.
  const asked = startProgram(
    env.execPath ?? process.execPath,
    isFile(script) ? [script] : [join(bin, "npm-cli.js"), "prefix", "-g"],
    { cwd: dirname(shimPath), timeout: 5_000, killSignal: "SIGKILL" },
    env,
  );
  const said = asked.status === 0 ? (asked.stdout.trim().split(/\r?\n/).pop() ?? "") : "";
  npmPrefixes.set(shimPath, said);
  return said;
}

/**
 * `npm.cmd` and `npx.cmd` run the npm of npm's global folder, when there is one,
 * before the one Node came with, and so does Core. They ask npm for that folder.
 */
function globalNpmEntry(shimPath: string, bundled: string, env: LaunchEnv): string {
  const tool = /^(npm|npx)\.cmd$/i.exec(basename(shimPath))?.[1]?.toLowerCase();
  if (tool === undefined || basename(bundled) !== `${tool}-cli.js`) return bundled;
  const prefix = npmPrefix(shimPath, dirname(bundled), env);
  if (!prefix || !isAbsolute(prefix)) return bundled;
  const entry = join(prefix, "node_modules", "npm", "bin", `${tool}-cli.js`);
  if (!isFile(entry)) return bundled;
  if (!mayStartFile(entry, namedFiles, env)) {
    const refused = new LaunchRefusedError(shimPath);
    refused.message = globalFolderInProject(prefix);
    throw refused;
  }
  return entry;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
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
 * resolved to a JS entry (condition (b), option (b)), with cross-spawn v7.0.6's
 * escape (lib/util/escape.js + lib/parse.js). That escape does NOT make free
 * text safe: a batch file expands its arguments again, and a quotation mark, a
 * line break, `%` or `!` can change them or run them. {@link planLaunch}
 * therefore calls this only with {@link CMD_SAFE_ARGUMENT} arguments; here it
 * keeps the command's own path and `=` in one piece. The caller runs the result
 * through `cmd.exe /d /s /c "<line>"` with `windowsVerbatimArguments`.
 */
export function escapeForCmdShim(file: string, args: readonly string[]): string {
  const doubleEscape = /\.(?:bat|cmd)$/i.test(file);
  const tokens = [
    escapeCommandToken(file),
    ...args.map((arg) => escapeArgumentToken(arg, doubleEscape)),
  ];
  return tokens.join(" ");
}

/** The environment {@link planLaunch} reads: lookup env plus the shell/node it may use. */
export interface LaunchEnv extends LookupEnv {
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
 * {@link LaunchPlan}). It reads the shim file and the files it names, and for
 * `npm.cmd` and `npx.cmd` asks npm for its global folder. Throws
 * {@link LaunchRefusedError} when nothing is safe to start.
 */
export function planLaunch(
  commandPath: string,
  args: readonly string[],
  env: LaunchEnv = {},
): LaunchPlan {
  const passthrough = { file: commandPath, argv: [...args] } as const;
  // A package's own script, as a project install hands it over.
  if (/\.[cm]?js$/i.test(commandPath))
    return { file: env.execPath ?? process.execPath, argv: [commandPath, ...args] };
  if (!isWindows(env)) return passthrough;
  if (!/\.(?:cmd|bat)$/i.test(commandPath)) return passthrough;

  const entry = resolveShimEntry(commandPath);
  if (entry !== null)
    return {
      file: env.execPath ?? process.execPath,
      argv: [globalNpmEntry(commandPath, entry, env), ...args],
    };
  const exe = resolveShimExe(commandPath);
  if (exe !== null) return { file: exe, argv: [...args] };
  if (commandPath.includes("&"))
    throw new LaunchRefusedError(
      commandPath,
      "its folder has an & in its name, and Core can't tell for certain which program the file starts",
    );

  if (!args.every((arg) => CMD_SAFE_ARGUMENT.test(arg)))
    throw new LaunchRefusedError(commandPath);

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
