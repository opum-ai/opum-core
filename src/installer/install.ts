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
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { exitCodes } from "../contract/exit-codes.js";
import { answeringVersion, foreignCommand, foreignCommandText, npmRootUnknown, packageCommands } from "./commands-answer.js";
import {
  detectModulePresence,
  findExecutable,
  findModuleCommand,
  listOpumCommandsOnPath,
  planLaunch,
  RUN_ELSEWHERE,
  type DetectedCommand,
  type ResolvedCommand,
} from "../launcher/presence.js";
import { KNOWN_MODULES, type KnownModule } from "../modules/known-modules.js";
import {
  detectManager,
  globalRoot,
  installEnv,
  managerExecutable,
  PARTNER_VERSION_TIMEOUT_MS,
  runExecutable,
  runManager,
  type ManagerDetection,
  type ManagerEnv,
  type ManagerRunResult,
  type PackageManager,
  type UsableManager,
} from "./package-manager.js";
import { startProgramAsync, type AsyncStartResult, type NeverForce } from "../launcher/start-program.js";
import { printable } from "../setup/questions.js";
import { BUN_FORCE, waitingFor } from "../setup/texts.js";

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
 * detectManager never returns pnpm (OCORE-74); the pnpm branch is kept only for
 * the version-lookup seam that installer.test.ts still tests.
 */
export const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

export interface InstallerIo {
  readonly stdout: { write(chunk: string): void };
  readonly stderr: { write(chunk: string): void };
}

/**
 * The installer seam, injectable so tests never touch the real machine (AC4).
 * `versionInfo` reads a package's registry version and its deprecation flag in
 * one lookup: with no version it is the registry's latest, with one it is that
 * exact version (OCORE-47, DEC-317 (a12) item 3).
 */
export interface InstallerDeps {
  detect(): ManagerDetection;
  globalRoot(manager: PackageManager): string | null;
  run(manager: PackageManager, args: readonly string[]): ManagerRunResult;
  versionInfo(
    manager: PackageManager,
    packageName: string,
    version?: string,
    timeoutMs?: number,
    // null: the lookup failed. undefined: it answered with something unreadable.
    // `notNetwork` gets the manager's message where the network is not why.
    notNetwork?: (said: string) => void,
  ): VersionInfo | null | undefined;
  /** Decides how a printed command is spelled; this machine's when left out. */
  readonly platform?: NodeJS.Platform | undefined;
  installedVersion(manager: PackageManager, packageName: string): string | null;
  listOnPath(): readonly ResolvedCommand[];
  detectPresence(id: string): DetectedCommand | null;
  /** Run a module's own command with `--version` (10 s limit, no shell); one exact version or null. */
  commandVersion(command: string): string | null;
  /** Whether one agent CLI (`claude`, `codex`) is on PATH; a lookup only, nothing is started. */
  executableOnPath(command: string): boolean;
}

/** One published version and whether the registry marks it deprecated. */
export interface VersionInfo {
  readonly version: string;
  readonly deprecated: boolean;
}

/** The accepted module ids, for the unknown-module message. */
export function acceptedSet(): string {
  return KNOWN_MODULES.map((module) => module.id).join(", ");
}

/**
 * A strict exact version: `x.y.z` with optional `-prerelease` and `+build`, and
 * nothing else — no leading `v`, tag, range, URL, whitespace or metacharacter.
 * It is semver 2.0.0's own grammar (semver.org), so the leading-zero and
 * identifier rules are enforced exactly:
 *   - X.Y.Z carry no leading zeros (semver 2.0.0 §2): `01.2.3` and `1.00.0` are
 *     not strict semver, and npm rejects them too, so they are not exact.
 *   - a pre-release is dot-separated identifiers (§9): a numeric identifier has
 *     no leading zeros and an identifier is never empty, so `1.0.0-rc.01`,
 *     `1.0.0-rc..1` and `1.0.0-.` are rejected (OCORE-52 N-2).
 *   - build metadata is dot-separated, non-empty identifiers (§10); leading
 *     zeros are allowed there (`1.0.0+build.001`).
 * Capture groups: 1=major, 2=minor, 3=patch, 4=pre-release (undefined when
 * absent), 5=build. Only this form may enter an install spec (a version is
 * untrusted input: `npm view` stdout, or a version read from an installed
 * manifest which, on Windows, would otherwise reach the cmd.exe fallback).
 */
const EXACT_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** True for an exact published version, the only form allowed in a spec. */
export function isExactVersion(value: string): boolean {
  return EXACT_VERSION.test(value);
}

/** The lowest version `opum add` and `opum update` may install (DEC-317 (a12) item 3). */
export const MINIMUM_INSTALL_VERSION = "1.0.0";

/**
 * True when `version` sorts below 1.0.0 by semver comparison: every 0.x,
 * including the 0.0.0 name-reservation stub, and 1.0.0-<prerelease> (which
 * sorts below its release). Build metadata is ignored, and a 1.x.y above
 * 1.0.0 is not below the floor.
 */
export function isBelowInstallFloor(version: string): boolean {
  // One grammar for "exact version" and "below the floor" (OCORE-52 N-3): exec
  // EXACT_VERSION itself, so tightening it (N-2) can never leave this floor
  // check parsing a form isExactVersion now refuses.
  const match = EXACT_VERSION.exec(version);
  // Fail closed: a version this predicate cannot parse is not a version add or update may install.
  // (isExactVersion has already refused it on every call path, so this is a belt on the export.)
  if (match === null) return true;
  const major = Number(match[1]);
  if (major !== 1) return major < 1;
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (minor !== 0 || patch !== 0) return false; // a later 1.x.y is above 1.0.0
  return match[4] !== undefined; // 1.0.0-<prerelease> sorts below 1.0.0
}

/**
 * Parse one `versionInfo` answer. npm and pnpm are asked for `version` and
 * `deprecated` together and print an object when both exist, a bare string when
 * only the version does; npm 12 prints that same object or string as a
 * one-entry JSON list, which is read as its entry (OCORE-74); bun prints the
 * version's manifest. An empty list, a list with two or more entries, a nested
 * list, or a list holding null or a number is not that answer. Anything else —
 * empty output, another shape, an inexact version — is unreadable (null), never
 * a guess.
 */
export function parseVersionInfo(text: string): VersionInfo | null {
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    if (parsed.length !== 1) return null;
    parsed = parsed[0];
  }
  if (typeof parsed === "string") return isExactVersion(parsed) ? { version: parsed, deprecated: false } : null;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as { version?: unknown; deprecated?: unknown };
  if (typeof record.version !== "string" || !isExactVersion(record.version)) return null;
  const deprecated = record.deprecated;
  return { version: record.version, deprecated: typeof deprecated === "string" && deprecated.length > 0 };
}

/** Strip one trailing newline (LF or CRLF) from a manager's stdout. */
export function trimTrailingNewline(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

/**
 * Refuse a version that is not exact: quote it so control characters are escaped. This is the
 * fail-closed exit 1 for an unreadable or malformed registry answer, OUTSIDE the ruling's exit-6
 * set (DEC-317 (a12) item 3 names only a version below 1.0.0 and a deprecated one as exit 6).
 */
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

/**
 * The advice that names what the user can actually do. It is keyed to the
 * REASON as well as to the source (OCORE-52 N-6): a deprecated version is not
 * fixed by "wait for a 1.x release" when the user may already be on a 1.x
 * line, so the deprecation reason names a release the registry does not mark
 * deprecated instead. A one-member version-line group has no pair-mate to
 * name (OCORE-65), so its advice keeps only the wait wording, matching the
 * `opum update` refusal.
 */
function installFix(
  hasMate: boolean,
  mateId: string | undefined,
  reason: "floor" | "deprecated",
): string {
  const release = reason === "floor" ? "a 1.x release" : "a release the registry does not mark deprecated";
  if (!hasMate) return `wait for ${release}`;
  return mateId === undefined
    ? `install the pair-mate first, or wait for ${release}`
    : `update ${mateId} to ${release}, or wait for one`;
}

/**
 * The agent CLIs whose plugin commands `opum add` names after a successful
 * install of context or tasks (OCORE-77 A). Finding one is a PATH lookup only:
 * nothing is started, and whether the plugin is already installed is not
 * known, so the printed sentence says to skip the commands when it is.
 * `install` is per-module because the two CLIs name the same plugin
 * differently (`plugin install` vs `plugin add`).
 */
export const AGENT_PLUGINS: readonly {
  readonly command: "claude" | "codex";
  readonly displayName: string;
  readonly marketplace: string;
  /** The command that installs one plugin of the marketplace, by its full name. */
  readonly plugin: (name: string) => string;
}[] = Object.freeze([
  Object.freeze({
    command: "claude",
    displayName: "Claude Code",
    marketplace: "claude plugin marketplace add opum-ai/opum-marketplace",
    plugin: (name: string) => `claude plugin install ${name}@opum`,
  }),
  Object.freeze({
    command: "codex",
    displayName: "Codex",
    marketplace: "codex plugin marketplace add opum-ai/opum-marketplace",
    plugin: (name: string) => `codex plugin add ${name}@opum`,
  }),
]);

/** The module's display name for the plugin sentence, or null when it has none (tracker). */
function pluginModuleName(module: KnownModule): string | null {
  if (module.id === "tasks") return "Opum Tasks";
  if (module.id === "context") return "Opum Context";
  return null;
}

/**
 * OCORE-77 A: after a successful `opum add`, name the plugin commands for each
 * agent CLI found on PATH, after the package manager's own output. Nothing for
 * tracker, nothing when no agent is found, and nothing when the install
 * failed; exit codes are unchanged.
 */
function printPluginCommands(
  module: KnownModule,
  io: InstallerIo,
  deps: InstallerDeps,
): void {
  const display = pluginModuleName(module);
  if (display === null) return;
  const blocks: string[] = [];
  for (const agent of AGENT_PLUGINS) {
    if (!deps.executableOnPath(agent.command)) continue;
    blocks.push(
      `To use ${display} in ${agent.displayName}, run (skip this if the plugin is already installed):\n${agent.marketplace}\n${agent.plugin(`opum-${module.id}`)}`,
    );
  }
  if (blocks.length > 0) io.stdout.write(`${blocks.join("\n\n")}\n`);
}

/**
 * The pre-rebrand packages (OCORE-77 B). When `opum update` finds none of the
 * Core-known modules installed but one of these is, it names the old package
 * and the `opum add` command that installs its successor. The lookup is the
 * package manager's global-root list — the same list update uses to decide
 * what is installed — never the PATH legacy-alias lookup: this sentence must
 * report the same facts update itself used, and the manifest list also sees a
 * 1.0.x alias package that a PATH scan for a `lore`/`quest` command could
 * miss. The printed version is read from the same manifest, so the sentence
 * makes no claim about what the installed package contains. Nothing is
 * installed or removed here, and the exit code stays 0.
 */
const LEGACY_PACKAGES: readonly {
  readonly packageName: string;
  readonly successorId: string;
  readonly successorPackage: string;
}[] = Object.freeze([
  Object.freeze({
    packageName: "@opum-ai/lore",
    successorId: "context",
    successorPackage: "@opum-ai/context",
  }),
  Object.freeze({
    packageName: "@opum-ai/quest",
    successorId: "tasks",
    successorPackage: "@opum-ai/tasks",
  }),
]);

/**
 * The refusal wording shared by `add` and `update`. `add` refuses a package
 * spec and says "installed"; `update` refuses a whole pair and says "updated",
 * but the floor and deprecation reasons, and the exit code, are the same.
 */
interface RefusalWording {
  readonly verb: "install" | "update";
  readonly fix: string;
}

function refusalTail(wording: RefusalWording): string {
  return `Instead, ${wording.fix}. Nothing was ${wording.verb === "install" ? "installed" : "updated"}.\n`;
}

/** Refuse a version below the 1.0.0 floor (DEC-317 (a12) item 3): exit 6, naming the version and the fix. */
function refuseBelowFloor(
  io: InstallerIo,
  target: string,
  version: string,
  wording: RefusalWording,
): number {
  io.stderr.write(
    `opum: refusing to ${wording.verb} ${target}@${version}: it is below ${MINIMUM_INSTALL_VERSION}, so it is not a release (0.0.0 is only the name reservation). ${refusalTail(wording)}`,
  );
  return exitCodes.validationOrDrift;
}

/** Refuse a resolved version the registry marks deprecated (DEC-317 (a12) item 3). */
function refuseDeprecated(
  io: InstallerIo,
  target: string,
  version: string,
  wording: RefusalWording,
): number {
  io.stderr.write(
    `opum: refusing to ${wording.verb} ${target}@${version}: the registry marks it deprecated. ${refusalTail(wording)}`,
  );
  return exitCodes.validationOrDrift;
}

/** For this one command: npm gives up after 2 minutes of silence, with one retry. */
export const NPM_INSTALL_LIMITS: readonly string[] = ["--fetch-timeout=120000", "--fetch-retries=1"];

/** The install subcommand plus the fixed flags and validated specs. */
function installArgs(manager: PackageManager, specs: readonly string[]): string[] {
  const verb = manager === "npm" ? "install" : "add";
  const flags = [...(manager === "npm" ? ["--no-force"] : []), ...(INSTALL_IGNORE_SCRIPTS ? ["--ignore-scripts"] : [])];
  return [verb, "-g", ...flags, ...specs];
}

type ManagerRefusal = Extract<ManagerDetection, { ok: false }>;

/** The tool's own global-install command prefix in a refusal text. */
export function installCommandName(tool: "pnpm" | "yarn" | "volta"): string {
  if (tool === "volta") return "volta install";
  return tool === "pnpm" ? "pnpm add -g" : "yarn global add";
}

/** Both facts of an `other` refusal: where this opum runs from, and npm's global folder. */
function otherFolders(refusal: Extract<ManagerRefusal, { kind: "other" }>): string {
  return `this opum runs from ${refusal.detail}, but the global folder of the npm on PATH is ${refusal.npmRoot}`;
}

/**
 * One plain-English refusal text for `opum add`/`opum update` when detection
 * reports a manager other than a global npm or bun install (OCORE-74). It
 * starts with `opum: ` and says nothing was changed. For pnpm/yarn/Volta the install
 * command is named; a pair member's version comes from its partner's own
 * command (never the legacy alias) when that prints one exact version, and is
 * never invented when it does not.
 */
export function managerRefusalText(
  refusal: ManagerRefusal,
  operation: "add" | "update",
  moduleId: string | undefined,
  deps: InstallerDeps,
): string {
  if (refusal.kind === "other") {
    return `opum: ${otherFolders(refusal)}. Nothing was changed. Use the npm that installed this opum, or install it again with: npm install -g --no-force @opum-ai/core\n`;
  }
  if (refusal.kind === "unreadable" && refusal.detail.endsWith(RUN_ELSEWHERE)) {
    return `opum: ${refusal.detail}\n`;
  }
  if (refusal.kind === "unreadable") {
    return `opum: this opum could not tell which package manager installed it: ${refusal.detail}. Nothing was changed. Repair npm or PATH and try again.\n`;
  }
  const tool = refusal.kind;
  const command = installCommandName(refusal.kind);
  const head = `opum: opum add and opum update work with npm and bun, but this opum was installed with ${tool}. Nothing was changed.`;
  if (operation === "update") {
    return `${head} Use ${command} to install @opum-ai/context and @opum-ai/tasks both at the same new version with ${tool}.\n`;
  }
  const module =
    moduleId === undefined
      ? undefined
      : KNOWN_MODULES.find((candidate) => candidate.id === moduleId);
  const mate = module === undefined ? undefined : mateOf(module);
  if (module !== undefined && mate === undefined) {
    return `${head} To install it with ${tool}, run: ${command} ${module.packageName}\n`;
  }
  const partnerVersion =
    mate === undefined ? null : deps.commandVersion(mate.command);
  if (module !== undefined && partnerVersion !== null) {
    return `${head} To install it with ${tool}, run: ${command} ${module.packageName}@${partnerVersion}\n`;
  }
  return `${head} Use ${command} to install @opum-ai/context and @opum-ai/tasks both at the same version with ${tool}.\n`;
}

/** Why `opum list` could not read the installed modules (OCORE-74). */
function listUnreadableReason(refusal: ManagerRefusal): string {
  if (refusal.kind === "unreadable") return refusal.detail;
  if (refusal.kind === "other") return otherFolders(refusal);
  return `this opum was installed with ${refusal.kind}`;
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

/** What `opum add` would run, or the exit code of the refusal already written. */
export type AddPlan =
  | {
      readonly ok: true;
      readonly product: KnownModule;
      readonly manager: UsableManager;
      readonly version: string;
      /** The manager's arguments for the install. */
      readonly args: readonly string[];
    }
  | { readonly ok: false; readonly exitCode: number };

function stop(exitCode: number): AddPlan {
  return { ok: false, exitCode };
}

/**
 * Everything `opum add <module>` does before it installs: find the version and
 * refuse a bad one, writing the refusal to `io`. Nothing is installed. An
 * unknown id is refused naming the accepted set (AC1). Q3 A: when the pair-mate
 * is installed, the mate's exact version; otherwise the registry latest.
 */
export function planAdd(id: string, io: InstallerIo, deps: InstallerDeps): AddPlan {
  const module = KNOWN_MODULES.find((candidate) => candidate.id === id);
  if (module === undefined) {
    io.stderr.write(
      `opum: unknown module ${JSON.stringify(id)}; accepted modules: ${acceptedSet()}\n`,
    );
    return stop(1);
  }

  const detection = deps.detect();
  if (!detection.ok) {
    io.stderr.write(managerRefusalText(detection, "add", id, deps));
    return stop(exitCodes.validationOrDrift);
  }
  const manager = detection.manager;
  let version: string | null = null;
  let deprecated = false;
  // Where the resolved version came from: a mate's pair-locked version, or the registry latest.
  let mateId: string | undefined;
  // Whether this module shares its version line with another row at all
  // (OCORE-65): a one-member group (tracker) has no pair-mate, so its refusal
  // must not tell the user to install one. Separate from `mateId`, which stays
  // undefined when a multi-member pair's mate is simply not installed.
  const mate = mateOf(module);
  const hasMate = mate !== undefined;
  if (ADD_USES_PAIR_MATE_VERSION) {
    if (mate !== undefined) {
      const mateVersion = deps.installedVersion(manager, mate.packageName);
      if (mateVersion !== null) {
        // A corrupt installed mate is a fact the user needs, not a reason to
        // silently fall back to the registry latest.
        if (!isExactVersion(mateVersion))
          return stop(refuseVersion(io, mate.packageName, mateVersion, "the installed mate version"));
        // The mate's version is a registry version too, so read its metadata:
        // a pair-locked install must not take a deprecated version either.
        const info = deps.versionInfo(manager, module.packageName, mateVersion);
        if (info == null || info.version !== mateVersion) {
          io.stderr.write(
            `opum: could not read the registry metadata for ${module.packageName}@${mateVersion} from ${manager}; refusing to install an unverified version\n`,
          );
          return stop(1);
        }
        version = info.version;
        deprecated = info.deprecated;
        mateId = mate.id;
      }
    }
  }
  if (version === null) {
    const info = deps.versionInfo(manager, module.packageName);
    if (info == null) {
      // No unpinned fallback: an install whose version we could not read must
      // refuse, naming the package and the manager (opum-doc review of #10).
      io.stderr.write(
        `opum: could not read a registry version for ${module.packageName} from ${manager}; refusing to install an unpinned spec\n`,
      );
      return stop(1);
    }
    if (!isExactVersion(info.version))
      return stop(refuseVersion(io, module.packageName, info.version, "the registry version"));
    version = info.version;
    deprecated = info.deprecated;
  }

  // DEC-317 (a12) item 3, after resolution and BEFORE any install: the 0.0.0
  // stub (and every 0.x) is never installable, and neither is a deprecated
  // version. Both are the command contract's validation/drift refusal (6).
  // DEC-317 (a12) item 3. An unreadable or malformed registry answer is the exit-1 refusal above,
  // not exit 6: the ruling names only the floor and deprecation as exit 6.
  if (isBelowInstallFloor(version))
    return stop(refuseBelowFloor(io, module.packageName, version, {
      verb: "install",
      fix: installFix(hasMate, mateId, "floor"),
    }));
  if (deprecated)
    return stop(refuseDeprecated(io, module.packageName, version, {
      verb: "install",
      fix: installFix(hasMate, mateId, "deprecated"),
    }));

  const spec = `${module.packageName}@${version}`;
  return { ok: true, product: module, manager, version, args: installArgs(manager, [spec]) };
}

/** The first command of `packageName` that belongs to another program, or null. */
function foreignFor(root: string | null, platform: NodeJS.Platform, packageName: string): string | null {
  if (root === null) return null;
  return foreignCommand(root, platform, packageName, packageCommands(root, packageName));
}

/** `opum add <module>` (AC1): {@link planAdd}, then the install it names. */
export function addModule(id: string, io: InstallerIo, deps: InstallerDeps): number {
  const plan = planAdd(id, io, deps);
  if (!plan.ok) return plan.exitCode;
  if (plan.manager === "npm") {
    const root = deps.globalRoot("npm");
    if (root === null) {
      io.stderr.write(npmRootUnknown);
      return exitCodes.validationOrDrift;
    }
    const foreign = foreignFor(root, deps.platform ?? process.platform, plan.product.packageName);
    if (foreign !== null) {
      io.stderr.write(foreignCommandText(foreign));
      return exitCodes.validationOrDrift;
    }
  }
  const code = report(deps.run(plan.manager, plan.args), io);
  if (code === 0) printPluginCommands(plan.product, io, deps);
  return code;
}

/**
 * `opum update` (AC2). Moves every installed Core-known module to one version
 * per pair, in one invocation per pair, and never installs a module the user
 * did not install. Q4 A: the target is the registry latest for the pair; if the
 * pair's registry versions differ, refuse and name both. DEC-317 (a12) item 3
 * applies here too (OCORE-48): a target below 1.0.0 or marked deprecated is
 * refused, and every pair is resolved before any install runs. The module table
 * is injectable (OCORE-51 N1) so a test can hold two pairs and prove that a
 * later pair's refusal leaves an earlier pair's install unrun; production
 * passes the one Core-owned table by default. A newer Core is only named.
 */
export function updateAll(
  io: InstallerIo,
  deps: InstallerDeps,
  modules: readonly KnownModule[] = KNOWN_MODULES,
): number {
  const begun = beginUpdate(io, deps, modules);
  if (typeof begun === "number") return begun;
  const { manager, plan, finish } = begun;
  for (const [index, pair] of plan.entries()) {
    const result = deps.run(manager, pairArgs(manager, pair));
    const code = report(result, io);
    if (code !== 0) return finish(failedPair(io, manager, plan, index, result.stderr !== "", code));
  }
  return finish(0);
}

interface PlannedPair {
  readonly members: readonly KnownModule[];
  readonly target: string;
}

interface Update {
  readonly manager: UsableManager;
  readonly plan: readonly PlannedPair[];
  /** After the installs: names a newer Core, and gives the exit code back. */
  readonly finish: (code: number) => number;
}

/** Everything of `opum update` before its installs: the exit code, or what to install. */
function beginUpdate(io: InstallerIo, deps: InstallerDeps, modules: readonly KnownModule[]): number | Update {
  const detection = deps.detect();
  if (!detection.ok) {
    io.stderr.write(managerRefusalText(detection, "update", undefined, deps));
    return exitCodes.validationOrDrift;
  }
  const lookups = limitedLookups(deps);
  const manager = detection.manager;
  const finish = (code: number): number => {
    // A registry that did not answer for a product is not asked about Core too.
    if (!lookups.unread()) noteNewerCore(manager, io, lookups.deps);
    return code;
  };
  const plan = planPairs(manager, io, lookups.deps, modules);
  if (typeof plan === "number") return finish(plan);
  if (manager === "npm") {
    const root = deps.globalRoot("npm");
    if (root === null) {
      io.stderr.write(npmRootUnknown);
      return exitCodes.validationOrDrift;
    }
    const platform = deps.platform ?? process.platform;
    for (const pair of plan) {
      for (const module of pair.members) {
        const foreign = foreignFor(root, platform, module.packageName);
        if (foreign !== null) {
          io.stderr.write(foreignCommandText(foreign));
          return exitCodes.validationOrDrift;
        }
      }
    }
  }
  return { manager, plan, finish };
}

/** What `opum update` needs beyond {@link InstallerDeps} to wait for npm after Ctrl-C. */
export interface WaitingDeps {
  /** Everything that blocks happens here; the returned start is never ended by force on its own. */
  prepare(manager: UsableManager, args: readonly string[], watch: NeverForce): () => Promise<AsyncStartResult>;
  /** The installed package is there: each of its commands answers `--version` with a version. */
  answers(manager: UsableManager, packageName: string): boolean;
}

/**
 * `updateAll` for the `opum` command (OCORE-92): the first Ctrl-C during an
 * install waits for the manager to finish, the second ends it, and both end
 * with 130. Nothing new starts after the first. After an install the manager
 * calls done, each product of the pair must be there at the version update
 * asked for, and its commands must answer it (OCORE-95); otherwise the update
 * stops with exit 1, naming the repair, and no later pair is tried.
 */
export async function updateAllWaiting(
  io: InstallerIo,
  deps: InstallerDeps & WaitingDeps,
  modules: readonly KnownModule[] = KNOWN_MODULES,
): Promise<number> {
  const begun = beginUpdate(io, deps, modules);
  if (typeof begun === "number") return begun;
  const { manager, plan, finish } = begun;
  const platform = deps.platform ?? process.platform;
  // Planned before anything runs: asking npm where it is blocks.
  const starts = plan.map((pair) =>
    deps.prepare(manager, pairArgs(manager, pair), {
      onFirstPress: () => io.stdout.write(`\n${waitingFor(manager, platform)}`),
    }),
  );
  for (const [index, start] of starts.entries()) {
    const result = await start();
    const pair = plan[index]!;
    if (result.outcome === "stopped") {
      io.stderr.write("Stopped.\n" + repairs(manager, platform, pair, deps) + GO_ON);
      return INTERRUPTED;
    }
    const code = report({ status: result.status, stdout: result.stdout, stderr: result.stderr + (result.error === undefined ? "" : `${result.error}\n`) }, io);
    if (code !== 0) {
      const failed = failedPair(io, manager, plan, index, result.stderr !== "", code);
      // A failed install can still have taken the old commands away.
      io.stderr.write(repairs(manager, platform, pair, deps));
      return finish(failed);
    }
    // npm and Bun can say they worked and leave another version, or none (OCORE-95).
    const still = wrongVersions(manager, platform, pair, deps);
    if (still !== "") {
      io.stderr.write(notTried(plan.slice(index + 1)) + still + GO_ON);
      return finish(1);
    }
    // And they can say they worked and leave a command that doesn't start.
    const broken = repairs(manager, platform, pair, deps);
    if (broken !== "") {
      io.stderr.write(notTried(plan.slice(index + 1)) + broken + GO_ON);
      return finish(1);
    }
  }
  return finish(0);
}

/**
 * Each product whose installed version is not the one the install asked for
 * (OCORE-95), with the same repair command {@link repairs} names. The found
 * version is what the manifest file on disk has; `missing` when it has none.
 */
function wrongVersions(
  manager: UsableManager,
  platform: NodeJS.Platform,
  pair: PlannedPair,
  deps: InstallerDeps,
): string {
  const npm = platform === "win32" ? "npm.cmd" : "npm";
  const args = installArgs(manager, specsOf(pair));
  // Bun restores a lost file of an installed version only when forced.
  if (manager === "bun") args.splice(2, 0, "--force");
  const command = `${manager === "bun" ? "bun" : npm} ${args.join(" ")}`;
  const wrong = pair.members
    .map((module) => ({ module, found: deps.installedVersion(manager, module.packageName) }))
    .filter(({ found }) => found !== pair.target)
    .map(
      ({ module, found }) =>
        `${productName(module)} is still ${found ?? "missing"}, not ${pair.target}. To repair it, run:\n  ${command}\n`,
    );
  // OCORE-95: with Bun, the sentence about its `--force` comes before the repair.
  return wrong.length === 0 ? "" : (manager === "bun" ? BUN_FORCE : "") + wrong.join("");
}

const GO_ON = "To go on, run: opum update\n";

const INTERRUPTED = 130;

/** Each product of the pair that doesn't answer, with the command that repairs it (after setup's `stoppedBroken`). */
function repairs(manager: UsableManager, platform: NodeJS.Platform, pair: PlannedPair, deps: WaitingDeps): string {
  const npm = platform === "win32" ? "npm.cmd" : "npm";
  const args = installArgs(manager, specsOf(pair));
  // Bun restores a lost file of an installed version only when forced.
  if (manager === "bun") args.splice(2, 0, "--force");
  const command = `${manager === "bun" ? "bun" : npm} ${args.join(" ")}`;
  const broken = pair.members
    .filter((module) => !deps.answers(manager, module.packageName))
    .map((module) => `${productName(module)} may not start now. To repair it, run:\n  ${command}\n`);
  // OCORE-95: with Bun, the sentence about its `--force` comes before the repair.
  return broken.length === 0 ? "" : (manager === "bun" ? BUN_FORCE : "") + broken.join("");
}

const CORE_PACKAGE = "@opum-ai/core";

/** What the version lookups of one `opum update` may take together, and one of them. */
const LOOKUPS_TIMEOUT_MS = 40_000;
const LOOKUP_TIMEOUT_MS = 10_000;

/**
 * `deps` for one command's version lookups, which share one limit; the installs
 * don't count against it. After a lookup without an answer no further one is made.
 */
export function limitedLookups(deps: InstallerDeps): {
  readonly deps: InstallerDeps;
  /** A lookup gave no answer, or one that can't be read. */
  readonly unread: () => boolean;
  /** A lookup gave no answer. */
  readonly dead: () => boolean;
} {
  let left = LOOKUPS_TIMEOUT_MS;
  let unread = false;
  let dead = false;
  return {
    unread: () => unread,
    dead: () => dead,
    deps: {
      ...deps,
      versionInfo: (manager, packageName, version, _timeoutMs, notNetwork) => {
        let info: VersionInfo | null | undefined = null;
        if (left > 0 && !dead) {
          const began = Date.now();
          info = deps.versionInfo(manager, packageName, version, Math.min(LOOKUP_TIMEOUT_MS, left), notNetwork);
          left -= Date.now() - began;
        }
        dead ||= info === null;
        unread ||= info == null;
        return info;
      },
    },
  };
}

/** How much of the manager's message a failed lookup shows. */
const MOST_MESSAGE = 2_000;

/** One retry after half a second, in place of npm's two after 10 s and more. */
const NPM_LOOKUP_RETRY = [
  "--fetch-retries=1",
  "--fetch-retry-mintimeout=500",
  "--fetch-retry-maxtimeout=500",
];

/**
 * Timeout, refused, DNS or a 5xx, in npm's words or bun's, or our own limit.
 * Anything else, such as a 404 or a refused login, is not the connection.
 */
function isNetworkFailure(result: ManagerRunResult): boolean {
  return (
    result.error?.includes("ETIMEDOUT") === true ||
    /\bcode (E5\d\d|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE|EIDLETIMEOUT|ERR_SOCKET_TIMEOUT)\b|\bnetwork timeout at:|^(ConnectionRefused|ConnectionClosed|ConnectionReset|DNSResolveFailed|FailedToOpenSocket|Timeout)\b|^5\d\d /m.test(
      // `color=always` in an .npmrc puts codes between `code` and the code.
      stripVTControlCharacters(result.stderr),
    )
  );
}

function productName(module: KnownModule): string {
  return pluginModuleName(module) ?? `Opum ${module.id.charAt(0).toUpperCase()}${module.id.slice(1)}`;
}

/** The products an install failed for, and how to try again (plan 2.5). */
function updateFailed(
  members: readonly KnownModule[],
  manager: UsableManager,
  said: boolean,
): string {
  const names = members.map(productName);
  const above = said ? " (its message is above)" : "";
  return `opum: ${names.join(" and ")}: ${manager} ended with an error${above}. To try again:\n    opum update\n`;
}

/** The text of plan 2.14. */
function coreBehind(
  latest: string,
  current: string,
  manager: UsableManager,
  platform: NodeJS.Platform,
): string {
  // Windows: `npm.cmd`, which PowerShell starts where it refuses `npm.ps1`.
  const npm = platform === "win32" ? "npm.cmd" : "npm";
  const command = manager === "bun" ? "bun add -g" : `${npm} install -g --no-force`;
  return (
    `Opum Core ${latest} is out, and you have ${current}. opum update doesn't update Core itself. Run:\n` +
    `  ${command} ${CORE_PACKAGE}@latest\n`
  );
}

/** Plan 2.14. Prints nothing for an unreadable or deprecated latest; no part in the exit code. */
function noteNewerCore(manager: UsableManager, io: InstallerIo, deps: InstallerDeps): void {
  const current = deps.installedVersion(manager, CORE_PACKAGE);
  if (current === null || !isExactVersion(current)) return;
  const latest = deps.versionInfo(manager, CORE_PACKAGE);
  if (latest == null || latest.deprecated || !isExactVersion(latest.version)) return;
  if (isNewerVersion(latest.version, current)) {
    const platform = deps.platform ?? process.platform;
    io.stdout.write(coreBehind(latest.version, current, manager, platform));
  }
}

/** Semver 2.0.0 precedence (section 11) of two exact versions: is `a` after `b`? */
export function isNewerVersion(a: string, b: string): boolean {
  const left = EXACT_VERSION.exec(a);
  const right = EXACT_VERSION.exec(b);
  if (left === null || right === null) return false;
  for (const part of [1, 2, 3]) {
    const difference = Number(left[part]) - Number(right[part]);
    if (difference !== 0) return difference > 0;
  }
  const pre = left[4];
  const other = right[4];
  // A release is after its pre-releases.
  if (pre === undefined || other === undefined) return pre === undefined && other !== undefined;
  const mine = pre.split(".");
  const theirs = other.split(".");
  for (let index = 0; index < Math.min(mine.length, theirs.length); index += 1) {
    const x = mine[index] ?? "";
    const y = theirs[index] ?? "";
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return Number(x) > Number(y);
    if (xNumber !== yNumber) return yNumber;
    return x > y;
  }
  return mine.length > theirs.length;
}

function planPairs(
  manager: UsableManager,
  io: InstallerIo,
  deps: InstallerDeps,
  modules: readonly KnownModule[],
): number | PlannedPair[] {
  // A second Ctrl-C can leave the folder of a product and nothing in it: still one of the user's products.
  const root = deps.globalRoot(manager);
  const installed = modules.filter(
    (module) =>
      deps.installedVersion(manager, module.packageName) !== null ||
      (root !== null && existsSync(join(root, ...module.packageName.split("/")))),
  );
  if (installed.length === 0) {
    // OCORE-77 B: when only a pre-rebrand package is installed, say which one
    // and which command installs its successor. The installed version is
    // printed exactly as the manifest reads, so the sentence is true for the
    // 0.x CLIs and for the 1.0.x alias packages alike.
    const legacy = LEGACY_PACKAGES.flatMap((legacyPackage) => {
      const version = deps.installedVersion(manager, legacyPackage.packageName);
      return version === null ? [] : [{ legacyPackage, version }];
    });
    if (legacy.length === 0) {
      io.stdout.write("opum: no Core-known modules are installed\n");
      return 0;
    }
    for (const { legacyPackage, version } of legacy) {
      io.stdout.write(
        `opum: no Core-known modules are installed, but the old package ${legacyPackage.packageName} is installed (version ${version}). Run \`opum add ${legacyPackage.successorId}\` to install its successor ${legacyPackage.successorPackage}.\n`,
      );
    }
    return 0;
  }

  // Resolve and validate EVERY pair target before running any install, so a
  // refusal on one pair cannot leave another pair already moved. DEC-317 (a12)
  // item 3, mirrored from `opum add` for update (OCORE-48).
  const plan: { members: readonly KnownModule[]; target: string }[] = [];
  for (const [pair, members] of groupByPair(installed)) {
    const fullPair = modules.filter((module) => module.pair === pair);
    const resolved = pairTarget(fullPair, manager, io, deps);
    if (!resolved.ok) return resolved.exitCode;
    plan.push({ members, target: resolved.target });
  }

  return plan;
}

const specsOf = ({ members, target }: PlannedPair): string[] => members.map((module) => `${module.packageName}@${target}`);

// No limit of ours and no forced end: npm stopped in the middle leaves the
// products broken, and npm giving up by itself keeps the old version.
const pairArgs = (manager: UsableManager, pair: PlannedPair): string[] => [
  ...installArgs(manager, specsOf(pair)),
  ...(manager === "npm" ? NPM_INSTALL_LIMITS : []),
];

const notTried = (later: readonly PlannedPair[]): string =>
  later
    .flatMap((pair) => pair.members)
    .map((module) => `${productName(module)} was not tried, because the update before it failed.\n`)
    .join("");

function failedPair(io: InstallerIo, manager: UsableManager, plan: readonly PlannedPair[], index: number, said: boolean, code: number): number {
  io.stderr.write(updateFailed(plan[index]!.members, manager, said) + notTried(plan.slice(index + 1)));
  return code;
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

/** A pair's one exact target version, or the exit code of the refusal that stopped it. */
type PairTarget =
  | { readonly ok: true; readonly target: string }
  | { readonly ok: false; readonly exitCode: number };

/**
 * The one exact version a pair moves to, or the exit code after reporting a
 * refusal (DEC-317 (a12) item 3, mirrored from `opum add` for update; OCORE-48):
 * every member's registry answer must be readable and exact (exit 1, fail
 * closed), the members must agree (exit 1), and the target must be at least
 * 1.0.0 and not deprecated (exit 6). No install runs before this returns.
 */
function pairTarget(
  fullPair: readonly KnownModule[],
  manager: PackageManager,
  io: InstallerIo,
  deps: InstallerDeps,
): PairTarget {
  if (!UPDATE_TO_REGISTRY_LATEST) {
    io.stderr.write("opum: no version source configured for update\n");
    return { ok: false, exitCode: 1 };
  }

  // Read each member's version AND deprecation flag in the same lookup. A
  // member whose answer is unreadable or malformed refuses here rather than
  // being silently dropped, so the pair is never moved on a partial reading.
  const infos: { module: KnownModule; info: VersionInfo }[] = [];
  for (const module of fullPair) {
    let said: string | undefined;
    const info = deps.versionInfo(manager, module.packageName, undefined, undefined, (text) => {
      said = text;
    });
    if (info == null) {
      // It can carry what a registry sent.
      const message = printable(stripVTControlCharacters(said ?? ""), MOST_MESSAGE);
      if (message !== "") io.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
      io.stderr.write(
        `opum: could not read a registry version for ${module.packageName} from ${manager}; refusing\n`,
      );
      // Not after an answer that was merely unreadable, or a refusal such as a 404.
      if (info === null && said === undefined) io.stderr.write("Check your connection, then run opum update again.\n");
      return { ok: false, exitCode: 1 };
    }
    if (!isExactVersion(info.version))
      return {
        ok: false,
        exitCode: refuseVersion(io, module.packageName, info.version, "the registry version"),
      };
    infos.push({ module, info });
  }

  const first = infos[0];
  if (first === undefined) {
    io.stderr.write(`opum: ${pairName(fullPair)} has no members to resolve\n`);
    return { ok: false, exitCode: 1 };
  }
  // Ordering (OCORE-51 N3): the pair's target is not established until every
  // member agrees, so an out-of-step pair refuses with exit 1 BEFORE the floor
  // and deprecation checks, which are exit 6. Exit 1 says the target is
  // unreadable/unknown; exit 6 says the target is known and not installable.
  const distinct = new Set(infos.map(({ info }) => info.version));
  if (distinct.size > 1) {
    io.stderr.write(outOfStep(fullPair, infos.map(({ info }) => info.version)));
    return { ok: false, exitCode: 1 };
  }

  const target = first.info.version;
  // DEC-317 (a12) item 3 for update: never move a pair to a version below the
  // floor or one the registry marks deprecated. Both are exit 6 and happen
  // before any install.
  if (isBelowInstallFloor(target))
    return {
      ok: false,
      exitCode: refuseBelowFloor(io, pairName(fullPair), target, {
        verb: "update",
        fix: "wait for a 1.x release",
      }),
    };
  if (infos.some(({ info }) => info.deprecated))
    return {
      ok: false,
      exitCode: refuseDeprecated(io, pairName(fullPair), target, {
        verb: "update",
        fix: "wait for a release the registry does not mark deprecated",
      }),
    };
  return { ok: true, target };
}

/** The refusal of a pair whose members have different versions on the registry. */
export function outOfStep(members: readonly KnownModule[], versions: readonly string[]): string {
  const named = members.map((module, index) => `${module.packageName} ${versions[index]}`).join(", ");
  return `opum: ${pairName(members)} is out of step on the registry (${named}); refusing to move them to different versions\n`;
}

/**
 * The group's name in update refusal text (OCORE-64): a multi-member version
 * line is `pair context+tasks`; a one-member group is `module tracker`, never
 * `pair tracker` (opum-doc ruling on OCORE-64).
 */
function pairName(members: readonly KnownModule[]): string {
  if (members.length === 1 && members[0] !== undefined) return `module ${members[0].id}`;
  return `pair ${members.map((module) => module.id).sort().join("+")}`;
}

/**
 * `opum list` (AC3, Q6 A). Each installed module with its version, legacy
 * aliases shown, Core-known modules under one heading and other `opum-*`
 * commands on PATH under a second.
 */
export function listInstalled(io: InstallerIo, deps: InstallerDeps): number {
  const detection = deps.detect();
  if (!detection.ok) {
    io.stderr.write(
      `opum: could not read the installed modules: ${listUnreadableReason(detection)}\n`,
    );
    return exitCodes.validationOrDrift;
  }
  const manager = detection.manager;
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
export function realInstallerDeps(options: RealInstallerOptions): InstallerDeps & WaitingDeps {
  const env = managerEnv(options);
  return {
    detect: () => detectManager(env),
    globalRoot: (manager) => globalRoot(manager, env),
    // npm installs get `npm_config_force=false`, whatever any setting says (OCORE-95).
    run: (manager, args) => runManager(manager, args, installEnv(manager, env)),
    prepare: (manager, args, watch) => {
      const failed = (error: string): AsyncStartResult => ({ outcome: "failed", status: null, stdout: "", stderr: "", error, ending: "own", tries: 1 });
      const file = managerExecutable(manager, env);
      if (file === null) return async () => failed(`opum: '${manager}' is not on PATH`);
      try {
        const planned = planLaunch(file, args, env);
        const windowsVerbatimArguments = planned.windowsVerbatimArguments ?? false;
        // Core's own folder, so that a project's .npmrc can't redirect it.
        return () => startProgramAsync(planned.file, planned.argv, { cwd: env.packageRoot, neverForce: watch, windowsVerbatimArguments }, installEnv(manager, env));
      } catch (error) {
        const { message } = error as Error;
        return async () => failed(`opum: ${message}`);
      }
    },
    answers: (manager, packageName) => {
      const root = globalRoot(manager, env);
      return root !== null && answeringVersion(manager, root, packageName, env) !== null;
    },
    platform: env.platform,
    versionInfo: (manager, packageName, version, timeoutMs, notNetwork) => {
      // The lookup must not read a registry from the cwd (opum-doc review of
      // #10): npm and bun take `-g`; pnpm rejects `-g`, so it gets an explicit
      // registry. runManager additionally pins the cwd to packageRoot.
      const spec = version === undefined ? packageName : `${packageName}@${version}`;
      // npm and pnpm answer `version` and `deprecated` in one JSON document
      // (an object when both fields exist, a bare string when only the version
      // does). bun's `pm view` prints only the first requested field, so it is
      // asked for the version's manifest instead. The pnpm branch is kept only
      // for the version-lookup seam (installer.test.ts); OCORE-74's detection
      // never returns pnpm as usable.
      const args =
        manager === "bun"
          ? ["pm", "view", "-g", spec, "--json"]
          : manager === "npm"
            ? ["view", "-g", spec, "version", "deprecated", "--json"]
            : ["view", `--registry=${PUBLIC_REGISTRY}`, spec, "version", "deprecated", "--json"];
      // One quick retry for a dropped connection or a busy registry. npm also
      // ends by itself where a wrapper or cmd.exe runs it and the limit reaches
      // only that.
      if (manager === "npm" && timeoutMs !== undefined)
        args.push(...NPM_LOOKUP_RETRY, `--fetch-timeout=${timeoutMs}`);
      const executable = timeoutMs === undefined ? null : managerExecutable(manager, env);
      const result =
        executable === null
          ? runManager(manager, args, env)
          : runExecutable(executable, args, env, timeoutMs);
      if (result.status !== 0) {
        if (!isNetworkFailure(result)) notNetwork?.(result.stderr);
        return null;
      }
      // Strip exactly one trailing newline (LF or CRLF). Any other whitespace
      // or text survives and makes parseVersionInfo refuse, never accept.
      return parseVersionInfo(trimTrailingNewline(result.stdout)) ?? undefined;
    },
    installedVersion: (manager, packageName) => {
      const root = globalRoot(manager, env);
      return root === null ? null : installedAt(root, packageName);
    },
    listOnPath: () => listOpumCommandsOnPath(env),
    detectPresence: (id) => detectModulePresence(id, env),
    commandVersion: (command) => {
      const executable = findModuleCommand(command, env);
      if (executable === null) return null;
      const result = runExecutable(
        executable,
        ["--version"],
        env,
        PARTNER_VERSION_TIMEOUT_MS,
      );
      if (result.status !== 0) return null;
      const version = trimTrailingNewline(result.stdout);
      return isExactVersion(version) ? version : null;
    },
    executableOnPath: (command) => findExecutable(command, env) !== null,
  };
}
