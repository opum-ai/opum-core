/**
 * The thin installer's three operations (OCORE-6; ADR section 2, DEC-330).
 *
 * `opum add` installs a known module with the package manager that installed
 * Core; `opum update` moves each installed pair to one exact version together
 * (the pair lock); `opum list` reports installed versions and separates
 * Core-known modules from other `opum-*` commands on PATH. `opum remove` is
 * post-1.0.0 (DEC-330 D6) and is not implemented here.
 *
 * Every manager invocation goes through {@link InstallerDeps.run}, whose real
 * default is the shell-free {@link runManager}. Argument text is built only
 * from table-validated ids (`@opum-ai/<id>`), a registry- or install-derived
 * version string, and the fixed `--ignore-scripts` flag — never free user text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  detectModulePresence,
  listOpumCommandsOnPath,
  type DetectedCommand,
  type ResolvedCommand,
} from "../launcher/presence.js";
import { KNOWN_MODULES, type KnownModule } from "../modules/known-modules.js";
import {
  detectManager,
  globalRoot,
  runManager,
  type ManagerEnv,
  type ManagerRunResult,
  type PackageManager,
} from "./package-manager.js";

/**
 * The ruled defaults (DEC-330 (a2), opum-ai/opum-doc#2272): Q3 pair-locked add,
 * Q4 registry-latest pair update, Q5 --ignore-scripts, Q6 legacy aliases shown.
 * Each is a constant so a later ruling changes behaviour in one place.
 */
export const ADD_USES_PAIR_MATE_VERSION = true;
export const UPDATE_TO_REGISTRY_LATEST = true;
export const INSTALL_IGNORE_SCRIPTS = true;
export const LIST_LEGACY_ALIASES = true;

/**
 * The public registry pnpm's version lookup is pinned to. npm and bun take
 * `-g` to ignore a cwd config; pnpm rejects `-g` (measured with pnpm 12.28.0),
 * so it gets an explicit registry and relies on runManager's cwd pin instead.
 */
export const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

export interface InstallerIo {
  readonly stdout: { write(chunk: string): void };
  readonly stderr: { write(chunk: string): void };
}

/** The installer seam, injectable so tests never touch the real machine (AC4). */
export interface InstallerDeps {
  detect(): PackageManager;
  globalRoot(manager: PackageManager): string | null;
  run(manager: PackageManager, args: readonly string[]): ManagerRunResult;
  latestVersion(manager: PackageManager, packageName: string): string | null;
  installedVersion(manager: PackageManager, packageName: string): string | null;
  listOnPath(): readonly ResolvedCommand[];
  detectPresence(id: string): DetectedCommand | null;
}

/** The accepted module ids, for the unknown-module message. */
export function acceptedSet(): string {
  return KNOWN_MODULES.map((module) => module.id).join(", ");
}

/**
 * A strict exact version: `x.y.z` with optional `-prerelease` and `+build`, and
 * nothing else — no leading `v`, tag, range, URL, whitespace or metacharacter.
 * Only this form may enter an install spec (a version is untrusted input:
 * `npm view` stdout, or a version read from an installed manifest which, on
 * Windows, would otherwise reach the cmd.exe fallback).
 */
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** True for an exact published version, the only form allowed in a spec. */
export function isExactVersion(value: string): boolean {
  return EXACT_VERSION.test(value);
}

/** Strip one trailing newline (LF or CRLF) from a manager's stdout. */
export function trimTrailingNewline(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

/** Refuse a version that is not exact: quote it so control characters are escaped. */
function refuseVersion(
  io: InstallerIo,
  packageName: string,
  value: string,
  source: string,
): number {
  io.stderr.write(
    `opum: refusing ${source} ${JSON.stringify(value)} for ${packageName}; expected an exact version\n`,
  );
  return 1;
}

/** The install subcommand plus the fixed flags and validated specs. */
function installArgs(manager: PackageManager, specs: readonly string[]): string[] {
  const verb = manager === "npm" ? "install" : "add";
  const flags = INSTALL_IGNORE_SCRIPTS ? ["--ignore-scripts"] : [];
  return [verb, "-g", ...flags, ...specs];
}

function report(result: ManagerRunResult, io: InstallerIo): number {
  if (result.stdout.length > 0) io.stdout.write(result.stdout);
  if (result.stderr.length > 0) io.stderr.write(result.stderr);
  return result.status ?? 1;
}

function mateOf(module: KnownModule): KnownModule | undefined {
  return KNOWN_MODULES.find(
    (candidate) => candidate.pair === module.pair && candidate.id !== module.id,
  );
}

/**
 * `opum add <module>` (AC1). An unknown id installs nothing and exits non-zero
 * naming the accepted set. Q3 A: when the pair-mate is installed, install this
 * module at the mate's exact version; otherwise install the registry latest.
 */
export function addModule(id: string, io: InstallerIo, deps: InstallerDeps): number {
  const module = KNOWN_MODULES.find((candidate) => candidate.id === id);
  if (module === undefined) {
    io.stderr.write(
      `opum: unknown module ${JSON.stringify(id)}; accepted modules: ${acceptedSet()}\n`,
    );
    return 1;
  }

  const manager = deps.detect();
  let version: string | null = null;
  if (ADD_USES_PAIR_MATE_VERSION) {
    const mate = mateOf(module);
    if (mate !== undefined) {
      const mateVersion = deps.installedVersion(manager, mate.packageName);
      if (mateVersion !== null) {
        // A corrupt installed mate is a fact the user needs, not a reason to
        // silently fall back to the registry latest.
        if (!isExactVersion(mateVersion))
          return refuseVersion(io, mate.packageName, mateVersion, "the installed mate version");
        version = mateVersion;
      }
    }
  }
  if (version === null) {
    const latest = deps.latestVersion(manager, module.packageName);
    if (latest === null) {
      // No unpinned fallback: an install whose version we could not read must
      // refuse, naming the package and the manager (opum-doc review of #10).
      io.stderr.write(
        `opum: could not read a registry version for ${module.packageName} from ${manager}; refusing to install an unpinned spec\n`,
      );
      return 1;
    }
    if (!isExactVersion(latest))
      return refuseVersion(io, module.packageName, latest, "the registry version");
    version = latest;
  }

  const spec = `${module.packageName}@${version}`;
  return report(deps.run(manager, installArgs(manager, [spec])), io);
}

/**
 * `opum update` (AC2). Moves every installed Core-known module to one version
 * per pair, in one invocation per pair, and never installs a module the user
 * did not install. Q4 A: the target is the registry latest for the pair; if the
 * pair's registry versions differ, refuse and name both.
 */
export function updateAll(io: InstallerIo, deps: InstallerDeps): number {
  const manager = deps.detect();
  const installed = KNOWN_MODULES.filter(
    (module) => deps.installedVersion(manager, module.packageName) !== null,
  );
  if (installed.length === 0) {
    io.stdout.write("opum: no Core-known modules are installed\n");
    return 0;
  }

  for (const [pair, members] of groupByPair(installed)) {
    const fullPair = KNOWN_MODULES.filter((module) => module.pair === pair);
    const target = pairTarget(fullPair, manager, io, deps);
    if (target === null) return 1;

    const specs = members.map((module) => `${module.packageName}@${target}`);
    const code = report(deps.run(manager, installArgs(manager, specs)), io);
    if (code !== 0) return code;
  }
  return 0;
}

function groupByPair(modules: readonly KnownModule[]): Map<string, KnownModule[]> {
  const groups = new Map<string, KnownModule[]>();
  for (const module of modules) {
    const members = groups.get(module.pair) ?? [];
    members.push(module);
    groups.set(module.pair, members);
  }
  return groups;
}

/** The one exact version a pair moves to, or null after reporting a refusal. */
function pairTarget(
  fullPair: readonly KnownModule[],
  manager: PackageManager,
  io: InstallerIo,
  deps: InstallerDeps,
): string | null {
  if (!UPDATE_TO_REGISTRY_LATEST) {
    io.stderr.write("opum: no version source configured for update\n");
    return null;
  }
  const latest = fullPair.map(
    (module) => [module, deps.latestVersion(manager, module.packageName)] as const,
  );
  for (const [module, version] of latest) {
    if (version !== null && !isExactVersion(version)) {
      io.stderr.write(
        `opum: refusing the registry version ${JSON.stringify(version)} for ${module.packageName}; expected an exact version\n`,
      );
      return null;
    }
  }
  const distinct = new Set(
    latest.map(([, version]) => version).filter((version): version is string => version !== null),
  );
  if (distinct.size === 0) {
    io.stderr.write(
      `opum: could not read a registry version for ${pairName(fullPair)} from ${manager}; refusing\n`,
    );
    return null;
  }
  if (distinct.size > 1) {
    const named = latest
      .map(([module, version]) => `${module.packageName} ${version ?? "(unknown)"}`)
      .join(", ");
    io.stderr.write(
      `opum: ${pairName(fullPair)} is out of step on the registry (${named}); refusing to move them to different versions\n`,
    );
    return null;
  }
  return [...distinct][0] ?? null;
}

function pairName(members: readonly KnownModule[]): string {
  return `pair ${members.map((module) => module.id).sort().join("+")}`;
}

/**
 * `opum list` (AC3, Q6 A). Each installed module with its version, legacy
 * aliases shown, Core-known modules under one heading and other `opum-*`
 * commands on PATH under a second.
 */
export function listInstalled(io: InstallerIo, deps: InstallerDeps): number {
  const manager = deps.detect();
  const knownCommands = new Set(KNOWN_MODULES.map((module) => module.command));
  const lines = ["Opum modules:"];

  for (const module of KNOWN_MODULES) {
    const version = deps.installedVersion(manager, module.packageName);
    if (version !== null) {
      lines.push(`  ${module.id} (${module.command})  ${version}`);
      continue;
    }
    if (LIST_LEGACY_ALIASES) {
      const legacy = deps.detectPresence(module.id);
      if (legacy?.legacy) {
        lines.push(
          `  ${module.id} (${module.command})  legacy ${legacy.command} (version unknown)`,
        );
        continue;
      }
    }
    lines.push(`  ${module.id} (${module.command})  not installed`);
  }

  const other = deps.listOnPath().filter((entry) => !knownCommands.has(entry.command));
  if (other.length > 0) {
    lines.push("");
    lines.push("Other opum-* commands on PATH:");
    for (const entry of other) lines.push(`  ${entry.command}  ${entry.path}`);
  }

  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** Read an installed package's version from a global root, or null. */
function installedAt(root: string, packageName: string): string | null {
  try {
    const manifestPath = join(root, ...packageName.split("/"), "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      version?: unknown;
    };
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

export interface RealInstallerOptions {
  /** Core's own install directory (the directory containing dist/). */
  readonly packageRoot: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly path?: string | undefined;
  readonly pathExt?: string | undefined;
  readonly comspec?: string | undefined;
  readonly systemRoot?: string | undefined;
}

function managerEnv(options: RealInstallerOptions): ManagerEnv {
  return {
    packageRoot: options.packageRoot,
    platform: options.platform ?? process.platform,
    path: options.path,
    pathExt: options.pathExt,
    comspec: options.comspec,
    systemRoot: options.systemRoot,
  };
}

/** The real installer seam: detection, shell-free invocation, filesystem reads. */
export function realInstallerDeps(options: RealInstallerOptions): InstallerDeps {
  const env = managerEnv(options);
  return {
    detect: () => detectManager(env),
    globalRoot: (manager) => globalRoot(manager, env),
    run: (manager, args) => runManager(manager, args, env),
    latestVersion: (manager, packageName) => {
      // The lookup must not read a registry from the cwd (opum-doc review of
      // #10): npm and bun take `-g`; pnpm rejects `-g`, so it gets an explicit
      // registry. runManager additionally pins the cwd to packageRoot.
      const args =
        manager === "npm"
          ? ["view", "-g", packageName, "version"]
          : manager === "bun"
            ? ["pm", "view", "-g", packageName, "version"]
            : ["view", `--registry=${PUBLIC_REGISTRY}`, packageName, "version"];
      const result = runManager(manager, args, env);
      if (result.status !== 0) return null;
      // Strip only the trailing newline; anything else (spaces, extra text)
      // stays and is rejected by isExactVersion rather than silently accepted.
      const version = trimTrailingNewline(result.stdout);
      return version.length > 0 ? version : null;
    },
    installedVersion: (manager, packageName) => {
      const root = globalRoot(manager, env);
      return root === null ? null : installedAt(root, packageName);
    },
    listOnPath: () => listOpumCommandsOnPath(env),
    detectPresence: (id) => detectModulePresence(id, env),
  };
}
