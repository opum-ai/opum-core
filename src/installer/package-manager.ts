/**
 * The package-manager seam for the thin installer (OCORE-6; DEC-330 D3 A).
 *
 * The manager that installed Core is detected at run time from the global
 * prefix it reports, defaulting to npm. Every manager invocation goes through
 * the launcher's `planLaunch` (via {@link runManager}) so a Windows npm/pnpm/bun
 * `.cmd` shim is resolved to the JS entry it wraps and run shell-free under
 * node — exactly like a module command, never through `shell: true` (OCORE-6
 * windows condition; the same fix as OCORE-5 condition (b)).
 */
import { spawnSync } from "node:child_process";
import { posix, win32 } from "node:path";

import {
  findExecutable,
  planLaunch,
  type LaunchEnv,
  type PresenceEnv,
} from "../launcher/presence.js";

export type PackageManager = "npm" | "bun" | "pnpm";

/** Detection order; the D3 A default is npm, reached when nothing matches. */
export const PACKAGE_MANAGERS: readonly PackageManager[] = Object.freeze([
  "npm",
  "pnpm",
  "bun",
]);

export interface ManagerRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The environment the manager seam reads; injectable so tests stay hermetic. */
export interface ManagerEnv extends PresenceEnv {
  /** Core's own install directory, matched against each manager's global prefix. */
  readonly packageRoot: string;
  readonly comspec?: string | undefined;
  readonly systemRoot?: string | undefined;
}

function pathsFor(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/** The full path of a manager's executable on PATH (`npm.cmd` on Windows), or null. */
export function managerExecutable(
  manager: PackageManager,
  env: ManagerEnv,
): string | null {
  return findExecutable(manager, env);
}

/** Run one manager command through the shell-free launch planner. */
export function runManager(
  manager: PackageManager,
  args: readonly string[],
  env: ManagerEnv,
): ManagerRunResult {
  const executable = managerExecutable(manager, env);
  if (executable === null)
    return { status: null, stdout: "", stderr: `opum: '${manager}' is not on PATH\n` };

  const launch: LaunchEnv = {
    platform: env.platform,
    comspec: env.comspec,
    systemRoot: env.systemRoot,
  };
  const plan = planLaunch(executable, args, launch);
  const result = spawnSync(plan.file, [...plan.argv], {
    encoding: "utf8",
    windowsVerbatimArguments: plan.windowsVerbatimArguments ?? false,
    // Pin the working directory to Core's own install dir so a checkout cannot
    // choose the registry through a cwd .npmrc/bunfig.toml (opum-doc's review
    // of #10). Detection and installs inherit the same pin.
    cwd: env.packageRoot,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** The global node_modules directory a manager reports for `-g`, or null. */
export function globalRoot(
  manager: PackageManager,
  env: ManagerEnv,
): string | null {
  const platform = env.platform ?? process.platform;
  const paths = pathsFor(platform);
  if (manager === "bun") {
    // `bun pm bin -g` prints <BUN_INSTALL>/bin; global packages live beside it
    // at <BUN_INSTALL>/install/global/node_modules.
    const result = runManager("bun", ["pm", "bin", "-g"], env);
    if (result.status !== 0) return null;
    const bin = lastLine(result.stdout);
    if (bin.length === 0) return null;
    return paths.join(paths.dirname(bin), "install", "global", "node_modules");
  }
  const result = runManager(manager, ["root", "-g"], env);
  if (result.status !== 0) return null;
  return lastLine(result.stdout) || null;
}

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  return last ?? "";
}

function isWithin(root: string, target: string, platform: NodeJS.Platform): boolean {
  const paths = pathsFor(platform);
  const fold = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  const normRoot = fold(paths.normalize(root)).replace(/[\\/]+$/, "");
  const normTarget = fold(paths.normalize(target));
  const sep = platform === "win32" ? "\\" : "/";
  return normTarget === normRoot || normTarget.startsWith(normRoot + sep);
}

/**
 * Detect which package manager installed Core (DEC-330 D3 A): ask each manager
 * on PATH for its global prefix and return the one whose prefix contains Core's
 * own install directory. Defaults to npm.
 */
export function detectManager(env: ManagerEnv): PackageManager {
  const platform = env.platform ?? process.platform;
  for (const manager of PACKAGE_MANAGERS) {
    if (managerExecutable(manager, env) === null) continue;
    const root = globalRoot(manager, env);
    if (root !== null && isWithin(root, env.packageRoot, platform)) return manager;
  }
  return "npm";
}
