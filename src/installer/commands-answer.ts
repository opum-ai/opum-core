/**
 * The one rule for "installed" (opum-doc, 29 December 2026): every command of
 * the package is there and answers `--version` with the installed version.
 * `opum setup` and `opum update` both use it.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { runExecutable, runManager, type ManagerEnv, type UsableManager } from "./package-manager.js";

const COMMAND_TIMEOUT_MS = 15_000;

/** Where the manager's global commands lie, from its global package folder. */
export function commandFolder(manager: UsableManager, root: string, platform: NodeJS.Platform): string {
  if (manager === "bun") return join(dirname(dirname(dirname(root))), "bin");
  return platform === "win32" ? dirname(root) : join(dirname(dirname(root)), "bin");
}

/** Bun's bin folder can be moved on its own, and then only Bun can name it. */
function movedBunFolder(env: ManagerEnv): string | null {
  const said = runManager("bun", ["pm", "bin", "-g"], env);
  return said.status === 0 ? said.stdout.trim().split(/\r?\n/).pop() || null : null;
}

/**
 * The installed version of a package whose every command answers it, each run by
 * its full path from the manager's own folder and never looked up on PATH; else null.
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
  let folder = commandFolder(manager, root, platform);
  // Windows: npm writes `name.cmd`, Bun `name.exe`.
  const file = (command: string): string | undefined =>
    (platform === "win32" ? [".cmd", ".exe"] : [""]).map((ext) => join(folder, command + ext)).find((path) => existsSync(path));
  if (manager === "bun" && file(commands[0]!) === undefined) folder = movedBunFolder(env) ?? folder;
  const answers = commands.every((command) => {
    const path = file(command);
    if (path === undefined) return false;
    const result = runExecutable(path, ["--version"], env, timeoutMs);
    return result.status === 0 && result.stdout.replace(/\r?\n$/, "") === version;
  });
  return answers ? version : null;
}
