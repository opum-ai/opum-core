/**
 * The package-manager seam for the thin installer (OCORE-6; DEC-330 D3 A;
 * OCORE-74). The manager that installed Core is detected at run time from the
 * global prefix it reports: in 1.0.0 `opum add` and `opum update` work only
 * for npm and bun, and stop cleanly for every other manager instead of
 * defaulting to npm. Every manager invocation goes through the launcher's
 * `planLaunch` (via {@link runManager}) so a Windows npm/pnpm/bun `.cmd` shim
 * is resolved to the JS entry it wraps and run shell-free under node — exactly
 * like a module command, never through `shell: true` (OCORE-6 windows
 * condition; the same fix as OCORE-5 condition (b)).
 */
import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

import {
  findExecutable,
  LaunchRefusedError,
  planLaunch,
  refusedCommand,
  RUN_ELSEWHERE,
  type LaunchEnv,
  type LaunchPlan,
} from "../launcher/presence.js";
import { ownHome, startProgram, type LookupEnv } from "../launcher/start-program.js";

/** Managers detection may return as usable (OCORE-74: npm and bun only). */
export type UsableManager = "npm" | "bun";

/**
 * Every manager the installer's seams can name. pnpm is retained only for the
 * version-lookup branch and its test (installer.test.ts's pnpm `--registry`
 * case); `detectManager` never returns it.
 */
export type PackageManager = UsableManager | "pnpm";

/** Why detection refused a package root other than a global npm or bun install. */
export type ManagerRefusalKind = "pnpm" | "yarn" | "volta" | "other" | "unreadable";

/** The outcome of {@link detectManager}: a usable manager, or a refusal kind with its reason. */
export type ManagerDetection =
  | { readonly ok: true; readonly manager: UsableManager }
  | {
      readonly ok: false;
      readonly kind: Exclude<ManagerRefusalKind, "other">;
      readonly detail: string;
    }
  | {
      readonly ok: false;
      readonly kind: "other";
      /** The folder this opum runs from. */
      readonly detail: string;
      /** The global folder of the npm on PATH. */
      readonly npmRoot: string;
    };

/** Detection order: npm then bun. No unknown-manager npm fallback (OCORE-74). */
export const PACKAGE_MANAGERS: readonly UsableManager[] = Object.freeze([
  "npm",
  "bun",
]);

/** Upper bound for the partner command's `--version` probe (OCORE-74). */
export const PARTNER_VERSION_TIMEOUT_MS = 10_000;

/**
 * What npm gets for an install, over what it inherits: its `force` is always
 * off, so it never overwrites a command of another program whatever any npmrc
 * or setting says (OCORE-95). The printed commands stay as they are; Bun's own
 * `--force` in the repair command stays.
 */
export const NPM_INSTALL_ENV: Readonly<NodeJS.ProcessEnv> = Object.freeze({
  npm_config_force: "false",
});

/** `env` for one install a manager runs: npm gets {@link NPM_INSTALL_ENV}, Bun nothing. */
export function installEnv(manager: PackageManager, env: ManagerEnv): ManagerEnv {
  return manager === "npm" ? { ...env, extraEnv: NPM_INSTALL_ENV } : env;
}

export interface ManagerRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
}

/** The environment the manager seam reads; injectable so tests stay hermetic. */
export interface ManagerEnv extends LookupEnv {
  /** Core's own install directory, matched against each manager's global prefix. */
  readonly packageRoot: string;
  readonly comspec?: string | undefined;
  readonly systemRoot?: string | undefined;
  /** bun's own folder settings; default to the process environment. */
  readonly bunInstallGlobalDir?: string | undefined;
  readonly bunInstall?: string | undefined;
  /** The user's home directory; defaults to the real one. */
  readonly home?: string | undefined;
}

function pathsFor(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

// Filesystem paths are normally host paths: fs.realpathSync reads this
// machine's filesystem, even when a test injects platform "win32" to exercise
// case rules. A Windows-shaped path on a POSIX host (a synthetic win32 fixture)
// is handled with win32 path rules so the injected-platform test works anywhere.
const hostPaths = process.platform === "win32" ? win32 : posix;

function isWindowsShaped(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function pathStyleFor(...values: string[]): typeof posix {
  if (values.some(isWindowsShaped)) return win32;
  return hostPaths;
}

/** The full path of a manager's executable on PATH (`npm.cmd` on Windows), or null. */
export function managerExecutable(
  manager: PackageManager,
  env: ManagerEnv,
): string | null {
  return findExecutable(manager, env);
}

function runPlan(
  executable: string,
  args: readonly string[],
  env: ManagerEnv,
  timeoutMs?: number,
): ManagerRunResult {
  const launch: LaunchEnv = {
    platform: env.platform,
    comspec: env.comspec,
    systemRoot: env.systemRoot,
    startFolder: env.startFolder,
    home: env.home,
    extraEnv: env.extraEnv,
  };
  let plan: LaunchPlan;
  try {
    plan = planLaunch(executable, args, launch);
  } catch (error) {
    if (!(error instanceof LaunchRefusedError)) throw error;
    return { status: 1, stdout: "", stderr: `opum: ${error.message}\n` };
  }
  const result = startProgram(plan.file, plan.argv, {
    windowsVerbatimArguments: plan.windowsVerbatimArguments ?? false,
    // A probe's time limit must hold for a command that ignores SIGTERM.
    ...(timeoutMs === undefined
      ? {}
      : { timeout: timeoutMs, killSignal: "SIGKILL" as const }),
    // Pin the working directory to Core's own install dir so a checkout cannot
    // choose the registry through a cwd .npmrc/bunfig.toml (opum-doc's review
    // of #10). Detection and installs inherit the same pin.
    cwd: env.packageRoot,
  }, env);
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error === undefined ? {} : { error: result.error.message }),
  };
}

/** Run one manager command through the shell-free launch planner. */
export function runManager(
  manager: PackageManager,
  args: readonly string[],
  env: ManagerEnv,
): ManagerRunResult {
  const executable = managerExecutable(manager, env);
  if (executable === null) {
    const reason = refusedCommand(manager, env) ?? `'${manager}' is not on PATH`;
    return { status: null, stdout: "", stderr: `opum: ${reason}\n` };
  }
  return runPlan(executable, args, env);
}

/**
 * Run one already-resolved executable through the same shell-free launch plan
 * as {@link runManager}, optionally bounded by `timeoutMs` (OCORE-74's partner
 * `--version` probe uses this).
 */
export function runExecutable(
  executable: string,
  args: readonly string[],
  env: ManagerEnv,
  timeoutMs?: number,
): ManagerRunResult {
  return runPlan(executable, args, env, timeoutMs);
}

interface GlobalRootQuery {
  readonly onPath: boolean;
  readonly result: ManagerRunResult | null;
  readonly root: string | null;
}

function queryGlobalRoot(
  manager: PackageManager,
  env: ManagerEnv,
): GlobalRootQuery {
  if (managerExecutable(manager, env) === null)
    return { onPath: false, result: null, root: null };
  const platform = env.platform ?? process.platform;
  const paths = pathsFor(platform);
  if (manager === "bun") {
    // The bin folder can be moved on its own (BUN_INSTALL_BIN, bunfig), so
    // the folders bun's settings name are tried first. The one Core really
    // lies in is the global root.
    const own = bunGlobalRoots(env, paths).find((root) =>
      matchesGlobalInstall(root, env.packageRoot, platform),
    );
    if (own !== undefined) return { onPath: true, result: null, root: own };
    // Last: `bun pm bin -g` prints <BUN_INSTALL>/bin; global packages live
    // beside it at <BUN_INSTALL>/install/global/node_modules.
    const result = runManager("bun", ["pm", "bin", "-g"], env);
    if (result.status !== 0) return { onPath: true, result, root: null };
    const bin = lastLine(result.stdout);
    if (bin.length === 0) return { onPath: true, result, root: null };
    return {
      onPath: true,
      result,
      root: paths.join(paths.dirname(bin), "install", "global", "node_modules"),
    };
  }
  const result = runManager(manager, ["root", "-g"], env);
  if (result.status !== 0) return { onPath: true, result, root: null };
  return { onPath: true, result, root: lastLine(result.stdout) || null };
}

/** bun's global package folders as its settings and default name them, in order. */
function bunGlobalRoots(env: ManagerEnv, paths: typeof posix): string[] {
  const globalDir = env.bunInstallGlobalDir ?? process.env.BUN_INSTALL_GLOBAL_DIR;
  const install = env.bunInstall ?? process.env.BUN_INSTALL;
  const roots: string[] = [];
  if (globalDir) roots.push(paths.join(globalDir, "node_modules"));
  if (install) roots.push(paths.join(install, "install", "global", "node_modules"));
  roots.push(
    paths.join(env.home ?? ownHome(), ".bun", "install", "global", "node_modules"),
  );
  return roots;
}

/** The global node_modules directory a manager reports for `-g`, or null. */
export function globalRoot(
  manager: PackageManager,
  env: ManagerEnv,
): string | null {
  return queryGlobalRoot(manager, env).root;
}

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  return last ?? "";
}

function firstNonEmptyLine(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length > 0) return line;
  }
  return "";
}

/**
 * The real path of a path, resolving its nearest existing parent first when the
 * path itself does not exist (OCORE-74). Real paths are what detection compares
 * so a symbolic link or junction prefix and a real package root meet.
 */
function realPath(value: string): string {
  const paths = pathStyleFor(value);
  let current = paths.resolve(value);
  const tail: string[] = [];
  for (;;) {
    try {
      let combined = paths.normalize(realpathSync.native(current));
      for (let index = tail.length - 1; index >= 0; index -= 1) {
        const segment = tail[index];
        if (segment !== undefined) combined = paths.join(combined, segment);
      }
      return combined;
    } catch {
      const parent = paths.dirname(current);
      if (parent === current)
        return paths.normalize(paths.resolve(value));
      tail.push(paths.basename(current));
      current = parent;
    }
  }
}

function normalizeForCompare(
  value: string,
  platform: NodeJS.Platform,
  paths: typeof posix,
): string {
  let normalized = paths.normalize(value);
  if (platform === "win32") normalized = normalized.toLowerCase();
  const root = paths.parse(normalized).root;
  let end = normalized.length;
  while (
    end > root.length &&
    (normalized.charAt(end - 1) === "/" || normalized.charAt(end - 1) === "\\")
  )
    end -= 1;
  return normalized.slice(0, end);
}

function isWithin(
  root: string,
  target: string,
  platform: NodeJS.Platform,
): boolean {
  const paths = pathStyleFor(root, target);
  const normRoot = normalizeForCompare(root, platform, paths);
  const normTarget = normalizeForCompare(target, platform, paths);
  const sep = paths.sep;
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normTarget === normRoot || normTarget.startsWith(prefix);
}

/**
 * True when `packageRoot` is `<globalRoot>/@opum-ai/core` itself, or lies
 * inside `globalRoot` (OCORE-74). Both sides are compared as real paths, and
 * without regard to case on Windows. Exported for the win32 case test.
 */
export function matchesGlobalInstall(
  globalRootPath: string,
  packageRootPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const paths = pathStyleFor(globalRootPath, packageRootPath);
  const globalReal = realPath(globalRootPath);
  const packageReal = realPath(packageRootPath);
  const scopedReal = realPath(paths.join(globalReal, "@opum-ai", "core"));
  if (
    normalizeForCompare(scopedReal, platform, paths) ===
    normalizeForCompare(packageReal, platform, paths)
  )
    return true;
  return isWithin(globalReal, packageReal, platform);
}

/** The manager layout named by a package root's real path segments, or null. */
function classifyPackageRoot(
  realPackageRoot: string,
): "pnpm" | "yarn" | "volta" | null {
  const segments = realPackageRoot
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
  // Volta: tools/image/packages/@opum-ai/core/<...>
  if (`/${segments.join("/")}/`.includes("/tools/image/packages/@opum-ai/core/"))
    return "volta";
  if (segments.includes(".pnpm")) return "pnpm";
  for (let index = 0; index + 2 < segments.length; index += 1) {
    if (
      segments[index] === "store" &&
      /^v\d+$/.test(segments[index + 1] ?? "") &&
      segments[index + 2] === "links"
    )
      return "pnpm";
  }
  for (let index = 0; index + 1 < segments.length; index += 1) {
    if (segments[index] !== "yarn") continue;
    if (segments[index + 1] === "global") return "yarn";
    if (segments[index + 1] === "data" && segments[index + 2] === "global")
      return "yarn";
  }
  return null;
}

/**
 * Detect which usable package manager installed Core (OCORE-74): ask npm and
 * bun on PATH for their global folder and match it against Core's own real
 * install path. When neither matches, the refusal kind comes from the package
 * root's real path segments (pnpm, yarn, Volta), otherwise from npm's readability
 * (`unreadable` with the exit and first error line) or `other`. There is no
 * npm default for an unknown manager.
 */
export function detectManager(env: ManagerEnv): ManagerDetection {
  const platform = env.platform ?? process.platform;
  let npmQuery: GlobalRootQuery | null = null;
  for (const manager of PACKAGE_MANAGERS) {
    const query = queryGlobalRoot(manager, env);
    if (manager === "npm") npmQuery = query;
    if (
      query.root !== null &&
      matchesGlobalInstall(query.root, env.packageRoot, platform)
    ) {
      return { ok: true, manager };
    }
  }

  const packageRootReal = realPath(env.packageRoot);
  const layout = classifyPackageRoot(packageRootReal);
  if (layout !== null)
    return { ok: false, kind: layout, detail: packageRootReal };

  if (npmQuery === null || !npmQuery.onPath) {
    // The detail stands within a sentence, so without the text's last period.
    const detail = refusedCommand("npm", env)?.slice(0, -1) ?? "npm is not on PATH";
    return { ok: false, kind: "unreadable", detail };
  }
  const npmResult = npmQuery.result;
  // A refusal that says what to do is passed on as it is.
  const said = npmResult?.stderr.trimEnd() ?? "";
  if (said.endsWith(RUN_ELSEWHERE))
    return { ok: false, kind: "unreadable", detail: said.slice("opum: ".length) };
  if (npmResult === null || npmResult.status !== 0) {
    const exit =
      npmResult === null || npmResult.status === null
        ? "no exit status"
        : String(npmResult.status);
    const firstError =
      npmResult === null
        ? ""
        : firstNonEmptyLine(npmResult.stderr) ||
          firstNonEmptyLine(npmResult.stdout) ||
          npmResult.error ||
          "";
    return {
      ok: false,
      kind: "unreadable",
      detail: `npm root -g exited ${exit}: ${firstError || "no error output"}`,
    };
  }
  if (npmQuery.root === null) {
    return {
      ok: false,
      kind: "unreadable",
      detail: "npm root -g printed nothing",
    };
  }
  return { ok: false, kind: "other", detail: packageRootReal, npmRoot: npmQuery.root };
}
