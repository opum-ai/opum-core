/**
 * The one rule for "installed" (opum-doc, 29 December 2026): every command of
 * the package is there and answers `--version` with the installed version.
 * `opum setup` and `opum update` both use it.
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

import { findExecutable, parseNpmShimEntry } from "../launcher/presence.js";
import { KNOWN_MODULES } from "../modules/known-modules.js";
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

/** The commands a package writes into the manager's command folder. */
export function packageCommands(root: string, packageName: string): string[] {
  const commands = new Set<string>();
  for (const module of KNOWN_MODULES) {
    if (module.packageName !== packageName) continue;
    commands.add(module.command);
  }
  if (packageName === "bun") {
    commands.add("bun");
    commands.add("bunx");
  }
  try {
    const manifest = JSON.parse(readFileSync(join(root, ...packageName.split("/"), "package.json"), "utf8")) as { bin?: unknown };
    if (manifest.bin !== null && typeof manifest.bin === "object" && !Array.isArray(manifest.bin)) {
      for (const command of Object.keys(manifest.bin)) commands.add(command);
    } else if (typeof manifest.bin === "string") {
      const leaf = packageName.split("/").pop();
      if (leaf !== undefined) commands.add(leaf);
    }
  } catch {}
  return [...commands];
}

/** The plain words shown before an install that would replace another program's command. */
export function foreignCommandText(path: string): string {
  const name = (path.split(/[\\/]/).pop() ?? path).replace(/\.(?:cmd|ps1)$/i, "");
  return `Another program named ${name} is already there:\n  ${path}\nnpm would remove it, so nothing was changed.\nMove or rename it, then run this again.\n`;
}

/** Shown before an npm install when npm won't say where its global commands are. */
export const npmRootUnknown =
  "npm didn't say where its global folder is, so nothing was changed. Run this again.\n";

function isAbsent(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Whether `target` is strictly inside `folder`, compared with win32 or POSIX rules. */
function insideFolder(folder: string, target: string, windows: boolean): boolean {
  if (windows) {
    const from = win32.normalize(folder).toLowerCase();
    const to = win32.normalize(target).toLowerCase();
    const rel = win32.relative(from, to);
    return rel !== "" && rel !== ".." && !rel.startsWith("..\\") && !win32.isAbsolute(rel);
  }
  const rel = relative(resolve(folder), resolve(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function foreignPosix(folder: string, root: string, packageName: string, commands: readonly string[]): string | null {
  const packageFolder = join(root, ...packageName.split("/"));
  const realPackage = (() => {
    try {
      return join(realpathSync(dirname(packageFolder)), basename(packageFolder));
    } catch {
      return null;
    }
  })();
  const inScope = `${sep}node_modules${sep}${packageName.split("/").join(sep)}${sep}`;
  /** `target` lies in this package of the same node_modules folder, reached over other links. */
  const sameFolder = (target: string): boolean => {
    const at = target.lastIndexOf(inScope);
    if (at === -1) return false;
    try {
      return realpathSync(target.slice(0, at + `${sep}node_modules`.length)) === realpathSync(root);
    } catch {
      return false;
    }
  };
  for (const command of commands) {
    const path = join(folder, command);
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if (isAbsent(error)) continue;
      return path;
    }
    if (!stat.isSymbolicLink()) return path;
    let text: string;
    try {
      text = readlinkSync(path);
    } catch {
      return path;
    }
    let target: string;
    if (isAbsolute(text)) {
      target = resolve(text);
    } else {
      try {
        target = resolve(realpathSync(dirname(path)), text);
      } catch {
        return path;
      }
    }
    const ours =
      insideFolder(packageFolder, target, false) || (realPackage !== null && insideFolder(realPackage, target, false)) || sameFolder(target);
    if (!ours) return path;
  }
  return null;
}

function windowsCmdOurs(path: string, body: string, folder: string, packageFolder: string): boolean {
  if (!/^\s*@echo off\b/i.test(body)) return false;
  if (!/\bsetlocal\b/i.test(body) || !/\bpathext\b/i.test(body)) return false;
  if (!/%_prog%|"%~dp0\\node(?:\.exe)?"/i.test(body)) return false;
  const entry = parseNpmShimEntry(path, body);
  if (entry === null || !insideFolder(packageFolder, entry, true)) return false;
  let programs = 0;
  for (const match of body.matchAll(/%(?:~dp0|dp0%)\\?([^"\r\n\t ]+)/gi)) {
    const reference = match[1] ?? "";
    if (reference.includes("%")) return false;
    if (/^node(?:\.exe)?$/i.test(reference.replace(/\\/g, "/"))) continue;
    const candidate = win32.join(win32.normalize(folder), reference.replace(/\//g, "\\"));
    if (!insideFolder(packageFolder, candidate, true)) return false;
    programs += 1;
  }
  return programs > 0;
}

function basedirOurs(body: string, folder: string, packageFolder: string, form: readonly RegExp[], node: RegExp): boolean {
  if (!form.every((pattern) => pattern.test(body))) return false;
  let programs = 0;
  for (const match of body.matchAll(/"\$basedir(?:_win)?[\\/]([^"]+)"/gi)) {
    const reference = match[1] ?? "";
    if (node.test(reference)) continue;
    const candidate = win32.join(win32.normalize(folder), reference.replace(/\//g, "\\"));
    if (!insideFolder(packageFolder, candidate, true)) return false;
    programs += 1;
  }
  return programs > 0;
}

const shellForm = [/^\s*#!\/bin\/sh\b/i, /\bbasedir\s*=/, /\$@|\$\{@\}/, /\bexec\s+(?:"\$basedir[\\/]node"|"\$PROG_EXE"|node\b)/i];
/** npm 12 names the program in PROG_EXE first: each value must be node. */
const nodeOnly = (body: string): boolean =>
  [...body.matchAll(/^\s*PROG_EXE=(.*?)\s*$/gm)].every((match) => /^(?:node(?:\.exe)?|"\$basedir\/node(?:\.exe)?")$/.test(match[1] ?? ""));
const shellProgramsOurs = (body: string, folder: string, packageFolder: string): boolean =>
  nodeOnly(body) && basedirOurs(body, folder, packageFolder, shellForm, /^node(?:\.exe)?$/i);

/** Every program path npm writes for a program with no `#!` line leads into the package. */
function directPathsOurs(references: readonly string[], folder: string, packageFolder: string): boolean {
  if (references.length === 0) return false;
  for (const reference of references) {
    if (reference === "" || reference.includes("%") || reference.includes("$")) return false;
    const candidate = win32.join(win32.normalize(folder), reference.replace(/\//g, "\\"));
    if (!insideFolder(packageFolder, candidate, true)) return false;
  }
  return true;
}

const shellDirectForm = [/^\s*#!\/bin\/sh\b/i, /\bbasedir\s*=/, /\$@|\$\{@\}/];
function shellDirectOurs(body: string, folder: string, packageFolder: string): boolean {
  if (!shellDirectForm.every((pattern) => pattern.test(body))) return false;
  const paths: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    for (const match of line.matchAll(/\bexec\s+"\$basedir[\\/]([^"]+)"/gi)) paths.push(match[1] ?? "");
  }
  return directPathsOurs(paths, folder, packageFolder);
}

const ps1Form = [/^\s*#!.*pwsh\b/i, /\$basedir\s*=/, /\$args\b/i, /&\s*"\$basedir[\\/]node(?:\.exe|\$exe)?"/i];
const ps1ProgramsOurs = (body: string, folder: string, packageFolder: string): boolean =>
  basedirOurs(body, folder, packageFolder, ps1Form, /^node(?:\.exe|\$exe)?$/i);

const ps1DirectForm = [/^\s*#!.*pwsh\b/i, /\$basedir\s*=/, /\$args\b/i];
function ps1DirectOurs(body: string, folder: string, packageFolder: string): boolean {
  if (!ps1DirectForm.every((pattern) => pattern.test(body))) return false;
  const paths: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    for (const match of line.matchAll(/&\s+"\$basedir[\\/]([^"]+)"/gi)) paths.push(match[1] ?? "");
  }
  return directPathsOurs(paths, folder, packageFolder);
}

const cmdDirectForm = [
  /^\s*@echo off\b/im,
  /^\s*goto\s+start\s*$/im,
  /^\s*:find_dp0\s*$/im,
  /^\s*set\s+dp0=%~dp0\s*$/im,
  /^\s*:start\s*$/im,
  /^\s*setlocal\s*$/im,
  /^\s*call\s+:find_dp0\s*$/im,
];
function windowsCmdDirectOurs(body: string, folder: string, packageFolder: string): boolean {
  if (!cmdDirectForm.every((pattern) => pattern.test(body))) return false;
  const paths: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:rem\b|::)/i.test(line)) continue;
    const match = /^\s*"%(?:dp0%|~dp0)[\\/]([^"]+)"/i.exec(line);
    if (match !== null) paths.push(match[1] ?? "");
  }
  return directPathsOurs(paths, folder, packageFolder);
}

function foreignWindows(folder: string, root: string, packageName: string, commands: readonly string[]): string | null {
  const packageFolder = join(root, ...packageName.split("/"));
  for (const command of commands) {
    for (const extension of ["", ".cmd", ".ps1"]) {
      const path = join(folder, command + extension);
      let stat;
      try {
        stat = lstatSync(path);
      } catch (error) {
        if (isAbsent(error)) continue;
        return path;
      }
      if (!stat.isFile()) return path;
      let body: string;
      try {
        body = readFileSync(path, "utf8");
      } catch {
        return path;
      }
      const ours =
        extension === ".cmd"
          ? windowsCmdOurs(path, body, folder, packageFolder) || windowsCmdDirectOurs(body, folder, packageFolder)
          : extension === ".ps1"
            ? ps1ProgramsOurs(body, folder, packageFolder) || ps1DirectOurs(body, folder, packageFolder)
            : shellProgramsOurs(body, folder, packageFolder) || shellDirectOurs(body, folder, packageFolder);
      if (!ours) return path;
    }
  }
  return null;
}

/**
 * The first path in npm's command folder that belongs to another program, or
 * null when every command of the package is absent or ours. `root` is npm's
 * global package folder, `packageName` is the package the install or update
 * would write, and `commands` are its commands.
 */
export function foreignCommand(root: string, platform: NodeJS.Platform, packageName: string, commands: readonly string[]): string | null {
  const folder = commandFolder("npm", root, platform);
  return platform === "win32"
    ? foreignWindows(folder, root, packageName, commands)
    : foreignPosix(folder, root, packageName, commands);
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
