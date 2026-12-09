/**
 * The ONE presence-detection seam (OCORE-5; OCORE-4 open point 7).
 *
 * Every PATH lookup, the legacy-alias fallback and the `opum-*` PATH scan live
 * here and nowhere else. When opum-doc rules the presence-detection API (point
 * 7), only this file changes; the launcher's dispatch, reserved-command
 * handling and tests are untouched. It is INTERNAL: it is not re-exported from
 * `@opum-ai/core`'s public index, so it freezes nothing at the 15 Dec API
 * freeze.
 *
 * Presence is detected by an executable being on PATH and NEVER by comparing
 * versions (DEC-305 (5)). The environment is injectable, so every rule here is
 * testable off any real PATH.
 */
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import { KNOWN_MODULES } from "../modules/known-modules.js";

/** The environment a lookup reads; injectable so tests never touch the real one. */
export interface PresenceEnv {
  readonly path?: string;
  readonly pathExt?: string;
  readonly platform?: NodeJS.Platform;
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

/** The extensions a bare command may carry on this platform ("" first). */
function commandExtensions(env: PresenceEnv): readonly string[] {
  if (!isWindows(env)) return [""];
  const raw = env.pathExt ?? process.env.PATHEXT ?? DEFAULT_PATHEXT;
  return ["", ...raw.split(";").filter((ext) => ext.length > 0)];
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
  const extensions = commandExtensions(env);
  for (const dir of pathDirectories(env)) {
    for (const ext of extensions) {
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
 * `opum-context` then `lore`). Used for the bare listing; the same rule is the
 * point-7 API modules consume once the 12 Dec ruling lands. It DETECTS and does
 * not run anything.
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
  const extensions = commandExtensions(env).filter((ext) => ext.length > 0);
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
      if (!command.startsWith("opum-") || byCommand.has(command)) continue;
      const candidate = join(dir, entry);
      if (isExecutableFile(candidate, windows)) byCommand.set(command, candidate);
    }
  }
  return [...byCommand.entries()]
    .map(([command, path]) => ({ command, path }))
    .sort((a, b) => a.command.localeCompare(b.command));
}

function stripExtension(entry: string, extensions: readonly string[]): string {
  const upper = entry.toUpperCase();
  for (const ext of extensions) {
    if (upper.endsWith(ext.toUpperCase()))
      return entry.slice(0, entry.length - ext.length);
  }
  return entry;
}
