/**
 * What setup looks at before it changes anything (plan 2.2 and 2.4): the checks
 * that stop it, and the facts the rest works from. Nothing here writes.
 */
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { packageVersion } from "../cli.js";
import { isBelowInstallFloor, isExactVersion, isNewerVersion, managerRefusalText, type InstallerDeps } from "../installer/install.js";
import { runExecutable, type ManagerEnv, type UsableManager } from "../installer/package-manager.js";
import { findExecutable } from "../launcher/presence.js";
import { allowedFolders } from "../launcher/start-program.js";
import * as texts from "./texts.js";
import type { AgentFound, AgentState, CheckDeps, CheckResult, EarlierCommand, Facts, Probe, ProductId, ProductState } from "./types.js";

/** The order the products are asked about in. */
export const PRODUCT_ORDER: readonly ProductId[] = ["tasks", "context", "tracker"];
export const packageName = (id: ProductId): string => `@opum-ai/${id}`;

/** A lookup for a remark may not hold setup up for longer. */
const LOOKUP_MS = 10_000;

/** The newer usable version of a package, or null. */
function newer(installer: InstallerDeps, manager: UsableManager, name: string, current: string): string | null {
  if (!isExactVersion(current)) return null;
  const latest = installer.versionInfo(manager, name, undefined, LOOKUP_MS);
  if (latest === null || latest === undefined) return null;
  if (latest.deprecated || !isExactVersion(latest.version)) return null;
  return isNewerVersion(latest.version, current) ? latest.version : null;
}

function gitHelp(probe: Probe, platform: NodeJS.Platform, ids: readonly string[]): texts.Help {
  const page = { page: texts.DOWNLOAD_GIT };
  if (platform === "darwin") return { command: "xcode-select --install" };
  if (platform === "win32") return probe.onPath("winget") ? { command: "winget install Git.Git" } : page;
  const by: readonly [string, string][] = [
    ["debian", "sudo apt install git"],
    ["ubuntu", "sudo apt install git"],
    ["fedora", "sudo dnf install git"],
    ["arch", "sudo pacman -S git"],
    ["suse", "sudo zypper install git"],
    ["opensuse", "sudo zypper install git"],
  ];
  const known = by.find(([id]) => ids.includes(id));
  return known === undefined ? page : { command: known[1] };
}

/** Node.js's own help on Linux is the script's: it asks the package lists. */
function nodeHelp(probe: Probe, platform: NodeJS.Platform): texts.Help {
  if (platform === "darwin" && probe.onPath("brew")) return { command: "brew install node" };
  if (platform === "win32" && probe.onPath("winget")) return { command: "winget install OpenJS.NodeJS.LTS" };
  return { page: texts.DOWNLOAD_NODE };
}

/** Where the manager's global commands lie, from its global package folder. */
export function commandFolder(manager: UsableManager, root: string, platform: NodeJS.Platform): string {
  if (manager === "bun") return join(dirname(dirname(dirname(root))), "bin");
  return platform === "win32" ? dirname(root) : join(dirname(dirname(root)), "bin");
}

export async function runChecks(deps: CheckDeps, look: { readonly agents: boolean } = { agents: true }): Promise<CheckResult> {
  const { probe, installer } = deps;
  const refuse = (message: string): CheckResult => ({ ok: false, message });
  const stopped: CheckResult = { ok: false, kind: "stopped" };
  const system = probe.system();
  const { platform } = system;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") return refuse(texts.unsupportedSystem(system.os));
  if (system.arch !== "x64" && system.arch !== "arm64") return refuse(texts.unsupportedArch(system.arch));
  if (platform === "linux" && !system.glibc) return refuse(texts.ALPINE);
  if (system.sudo) return refuse(texts.SUDO);
  if (Number(system.nodeVersion.split(".")[0]) < 22)
    return refuse(texts.nodeTooOld(system.nodeVersion, nodeHelp(probe, platform)));
  const gitVersion = probe.version("git");
  if (gitVersion === null) return refuse(texts.gitMissing(gitHelp(probe, platform, system.linuxIds)));

  const detection = installer.detect();
  let manager: Facts["manager"];
  let root: string | null = null;
  if (detection.ok) {
    manager = { usable: true, name: detection.manager, version: probe.version(detection.manager) ?? "" };
    root = installer.globalRoot(detection.manager);
    if (root !== null && probe.inProject(root)) return refuse(texts.projectFolder(root));
    // Bun says itself what it can't write.
    if (detection.manager === "npm" && root !== null && !probe.writable(root)) return refuse(texts.npmNotWritable(root, platform));
  } else if (detection.kind === "other" || detection.kind === "unreadable") {
    return refuse(managerRefusalText(detection, "add", undefined, installer));
  } else manager = { usable: false, name: detection.kind, version: probe.version(detection.kind) ?? "" };
  const usable = manager.usable ? manager.name : null;
  const lookup = (name: string, current: string): string | null =>
    usable === null ? null : newer(installer, usable, name, current);

  const products = PRODUCT_ORDER.map((id): ProductState => {
    const version = usable === null ? null : installer.installedVersion(usable, packageName(id));
    // Looking at files only: a manifest alone, as a stopped install can leave it, is not installed.
    const name = packageName(id);
    if (usable !== null && root !== null && (version !== null || probe.present(root, name)) && probe.wholeVersion(usable, root, name) === null)
      return { id, kind: "broken" };
    if (usable !== null && version !== null) {
      const latest = lookup(packageName(id), version);
      return latest === null ? { id, kind: "installed", version } : { id, kind: "outdated", version, latest };
    }
    const there = installer.detectPresence(id);
    // A command left in the manager's own folder without its package is no other installation.
    const leftover = there !== null && usable !== null && root !== null && dirname(there.path) === commandFolder(usable, root, platform);
    return there !== null && !there.legacy && !leftover ? { id, kind: "elsewhere", path: there.path } : { id, kind: "missing" };
  });

  const found = look.agents ? await deps.agents.find() : { kind: "found" as const, agents: [] };
  if (found.kind === "stopped") return stopped;
  const { agents } = found;
  const states: Partial<Record<AgentFound["id"], AgentState | null>> = {};
  for (const agent of agents) {
    const state = await deps.agents.state(agent);
    if (state !== null && "kind" in state) return stopped;
    states[agent.id] = state;
  }

  const earlier: EarlierCommand[] = [];
  for (const command of ["lore", "quest"] as const) {
    const version = usable === null ? null : installer.installedVersion(usable, `@opum-ai/${command}`);
    if (version !== null && isExactVersion(version) && isBelowInstallFloor(version)) earlier.push({ command, version });
  }

  const coreVersion = probe.coreVersion();
  return {
    ok: true,
    facts: {
      system,
      coreVersion,
      newerCore: lookup("@opum-ai/core", coreVersion),
      manager,
      gitVersion,
      products,
      bunVersion: probe.version("bun"),
      agents,
      states,
      earlier,
      pathFolder: usable === null || root === null || probe.onPath("opum") ? null : commandFolder(usable, root, platform),
    },
  };
}

/** Is this Bun new enough for Tracker? */
export function bunSuffices(version: string | null): boolean {
  return version !== null && !isNewerVersion(texts.BUN_MINIMUM, version);
}

function osRelease(): readonly string[] {
  try {
    const fields = readFileSync("/etc/os-release", "utf8").matchAll(/^(?:ID|ID_LIKE)="?([^"\n]*)"?$/gm);
    return [...fields].flatMap((field) => (field[1] ?? "").split(/[ -]+/));
  } catch {
    return [];
  }
}

/** The real probe of this machine. `env.packageRoot` is Core's own folder. */
export function realProbe(env: ManagerEnv): Probe {
  const version: Probe["version"] = (command) => {
    const file = findExecutable(command, env);
    if (file === null) return null;
    // macOS's /usr/bin/git only opens a window without the developer tools.
    if (command === "git" && process.platform === "darwin" && file === "/usr/bin/git") {
      const select = findExecutable("xcode-select", env);
      if (select === null || runExecutable(select, ["-p"], env, LOOKUP_MS).status !== 0) return null;
    }
    const result = runExecutable(file, ["--version"], env, LOOKUP_MS);
    return result.status === 0 ? (/\d+\.\d+\.\d+/.exec(result.stdout)?.[0] ?? null) : null;
  };
  return {
    system: () => {
      const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
      const names: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
      return {
        platform: process.platform,
        os: names[process.platform] ?? process.platform,
        arch: process.arch,
        nodeVersion: process.versions.node,
        glibc: process.platform !== "linux" || header?.glibcVersionRuntime !== undefined,
        sudo: process.getuid?.() === 0 && Boolean(process.env.SUDO_USER) && process.env.SUDO_USER !== "root",
        linuxIds: process.platform === "linux" ? osRelease() : [],
      };
    },
    version,
    onPath: (command) => findExecutable(command, env) !== null,
    writable: (folder) => {
      // A folder npm has not made yet is judged by its nearest parent.
      for (let at = folder; ; at = dirname(at)) {
        try {
          accessSync(at, constants.W_OK);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(at) === at) return false;
        }
      }
    },
    wholeVersion: (manager, root, name) => {
      try {
        const folder = join(root, ...name.split("/"));
        const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as {
          version?: unknown;
          bin?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        const commands = Object.entries(manifest.bin ?? {});
        const bin = commandFolder(manager, root, process.platform);
        // Windows: npm writes `name.cmd` shims, Bun `name.exe`.
        // A bin folder moved by Bun's own settings can't be judged.
        const linked = (command: string): boolean => (manager === "bun" && (!existsSync(bin) || findExecutable(command, env) !== null)) ||
          (process.platform === "win32" ? [".cmd", ".exe"] : [""]).some((ext) => existsSync(join(bin, command + ext)));
        // The program itself comes in a package of its own for each platform.
        const platform = `${name}-${process.platform}-${process.arch}`;
        const native = (): boolean => {
          if (manifest.optionalDependencies?.[platform] === undefined) return true;
          const at = [join(folder, "node_modules"), root].map((base) => join(base, ...platform.split("/"))).find((dir) => existsSync(join(dir, "package.json")));
          const suffix = process.platform === "win32" ? ".exe" : "";
          return at !== undefined && commands.every(([command]) => existsSync(join(at, "bin", command + suffix)));
        };
        const whole = commands.length > 0 && commands.every(([command, entry]) => existsSync(join(folder, entry)) && linked(command)) && native();
        return whole && typeof manifest.version === "string" ? manifest.version : null;
      } catch {
        return null;
      }
    },
    // The same rule that keeps a PATH folder of the project from being used.
    inProject: (folder) => {
      try {
        accessSync(folder);
      } catch {
        return false;
      }
      return allowedFolders({ ...env, path: folder }).length === 0;
    },
    coreVersion: () => packageVersion(),
    where: (command) => findExecutable(command, env),
    present: (root, name) => existsSync(join(root, ...name.split("/"))),
  };
}
