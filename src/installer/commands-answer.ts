/**
 * The one rule for "installed" (opum-doc, 29 December 2026): every command of
 * the package is there and answers `--version` with the installed version.
 * `opum setup` and `opum update` both use it.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { findExecutable } from "../launcher/presence.js";
import { BUN_MINIMUM } from "../setup/texts.js";
import { isNewerVersion } from "./install.js";
import { runExecutable, runManager, type ManagerEnv, type UsableManager } from "./package-manager.js";

const COMMAND_TIMEOUT_MS = 15_000;

/** Is this Bun new enough for Tracker? */
export function bunSuffices(version: string | null): boolean {
  return version !== null && !isNewerVersion(BUN_MINIMUM, version);
}

/** Opum Tracker starts with Bun, so without one it can't answer and installing it again wouldn't help. */
function trackerCannotStart(name: string, env: ManagerEnv): boolean {
  if (name !== "@opum-ai/tracker") return false;
  const bun = findExecutable("bun", env);
  if (bun === null) return true;
  const said = runExecutable(bun, ["--version"], env, COMMAND_TIMEOUT_MS);
  return !bunSuffices(said.status === 0 ? (/\d+\.\d+\.\d+/.exec(said.stdout)?.[0] ?? null) : null);
}

/** Where the manager's global commands lie, from its global package folder. */
export function commandFolder(manager: UsableManager, root: string, platform: NodeJS.Platform): string {
  if (manager === "bun") return join(dirname(dirname(dirname(root))), "bin");
  return platform === "win32" ? dirname(root) : join(dirname(dirname(root)), "bin");
}

/** Bun's bin folder can be moved on its own, so Bun is asked where it is. */
function saidBunFolder(env: ManagerEnv): string | null {
  const said = runManager("bun", ["pm", "bin", "-g"], env);
  return said.status === 0 ? said.stdout.trim().split(/\r?\n/).pop() || null : null;
}

/** Where the manager's global commands lie, the way `answeringVersion` finds them: Bun is asked. */
export function commandFolderWhere(manager: UsableManager, root: string, env: ManagerEnv): string {
  const said = manager === "bun" ? saidBunFolder(env) : null;
  return said ?? commandFolder(manager, root, env.platform ?? process.platform);
}

/**
 * The installed version of a package whose every command answers it, each run by
 * its full path from the manager's own folder and never looked up on PATH; else
 * null. The files alone judge Tracker without a Bun that can start it, and a
 * product whose commands Bun can't locate.
 *
 * Not to be called while npm or Bun is installing: `bun add -g --force` writes
 * every global package anew.
 */
export function answeringVersion(
  manager: UsableManager,
  root: string,
  name: string,
  env: ManagerEnv,
  timeoutMs: number = COMMAND_TIMEOUT_MS,
): string | null {
  const platform = env.platform ?? process.platform;
  let manifest: { version?: unknown; bin?: Record<string, string> };
  try {
    manifest = JSON.parse(readFileSync(join(root, ...name.split("/"), "package.json"), "utf8")) as typeof manifest;
  } catch {
    return null;
  }
  const { version } = manifest;
  const commands = Object.keys(manifest.bin ?? {});
  if (typeof version !== "string" || commands.length === 0) return null;
  const said = manager === "bun" ? saidBunFolder(env) : null;
  const folder = said ?? commandFolder(manager, root, platform);
  // Windows: npm writes `name.cmd`, Bun `name.exe`.
  const file = (command: string): string | undefined =>
    (platform === "win32" ? [".cmd", ".exe"] : [""]).map((ext) => join(folder, command + ext)).find((path) => existsSync(path));
  const entries = (): boolean => Object.values(manifest.bin!).every((entry) => existsSync(join(root, ...name.split("/"), entry)));
  // Where Bun won't name its folder and nothing is in the usual one, only the files can tell.
  if (manager === "bun" && said === null && commands.every((command) => file(command) === undefined)) return entries() ? version : null;
  if (trackerCannotStart(name, env)) return entries() && commands.every((command) => file(command) !== undefined) ? version : null;
  const answers = commands.every((command) => {
    const path = file(command);
    if (path === undefined) return false;
    const result = runExecutable(path, ["--version"], env, timeoutMs);
    return result.status === 0 && result.stdout.replace(/\r?\n$/, "") === version;
  });
  return answers ? version : null;
}
