import { readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";

import {
  detectModulePresence,
  listOpumCommandsOnPath,
  LaunchRefusedError,
  planLaunch,
  refusedCommand,
  resolveLauncherCommand,
  type DetectedCommand,
  type ResolvedCommand,
} from "./launcher/presence.js";
import { startFolderGone, startProgram } from "./launcher/start-program.js";
import {
  acceptedSet,
  addModule,
  listInstalled,
  realInstallerDeps,
  updateAll,
  updateAllWaiting,
  type InstallerDeps,
  type WaitingDeps,
} from "./installer/install.js";
import { installedOpumIsCmd, watchOpum } from "./installer/powershell.js";
import { KNOWN_MODULES } from "./modules/known-modules.js";
import { NOT_FROM_MAIN } from "./setup/texts.js";

/**
 * The streams the CLI writes through. Injecting them keeps the command
 * testable without capturing process stdout; the published bin passes the
 * process streams and nothing else.
 */
export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

/**
 * The child-process and signal seam, injectable so dispatch, stdio and
 * exit-code passthrough are testable without spawning a real command. The bin
 * uses {@link defaultDeps}; tests supply fakes. Presence-detection intent lives
 * in `./launcher/presence.ts` (the ONE seam for open point 7); this object just
 * threads it, plus the exec and signal behaviour, through `main`.
 */
export interface LauncherDeps {
  /** Strict `opum-<name>` lookup for dispatch (never a legacy exec). */
  resolve(name: string): ResolvedCommand | null;
  /** Presence detection with the legacy-alias fallback, for the bare listing. */
  detect(name: string): DetectedCommand | null;
  /** Every `opum-*` command on PATH. */
  list(): readonly ResolvedCommand[];
  /** The text for an `opum-<name>` that is on PATH and may not start. */
  refused?(name: string): string | null;
  folderGone?(): boolean;
  /** Run the module, inheriting the standard streams; report how it ended. */
  run(path: string, args: readonly string[], ownModule?: boolean): {
    status: number | null;
    signal: NodeJS.Signals | null;
  };
  /** Re-raise a signal on this process; returns the 128+N fallback if it cannot terminate. */
  rethrowSignal(signal: NodeJS.Signals): number;
}

const USAGE = `Usage: opum <command> [options]
       opum <name> [args...]

Commands:
  setup            Install products, agent plugins and skills
  list             List installed modules
  add <module>     Install a module
  update           Move each installed pair to its latest version

Options:
  --version        Print the version
  --help           Print this help
`;

const ADD_HELP = `Usage: opum add <module>

Installs a module. The modules: ${acceptedSet()}
`;

const UPDATE_HELP = `Usage: opum update

Moves each installed product to its latest version. It doesn't update Opum Core itself;
it names the command for that when a newer Core is out.
`;

/** The version in this package's own package.json, read at run time. */
export function packageVersion(): string {
  const manifest = JSON.parse(
    readFileSync(join(__dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  return manifest.version;
}

const defaultDeps: LauncherDeps = {
  resolve: (name) => resolveLauncherCommand(name),
  detect: (name) => detectModulePresence(name),
  list: () => listOpumCommandsOnPath(),
  refused: (name) => refusedCommand(`opum-${name}`),
  folderGone: () => startFolderGone(),
  run: (path, args, ownModule) => {
    // planLaunch resolves Windows `.cmd` shims to their JS entry (no cmd.exe),
    // uses cmd.exe for an unresolvable batch file only with arguments that mean
    // nothing to it (otherwise it throws), and passes a POSIX command or Windows
    // executable straight through. `shell` is never set (OCORE-5 (b)).
    const plan = planLaunch(path, args);
    const result = startProgram(plan.file, plan.argv, {
      stdio: "inherit",
      windowsVerbatimArguments: plan.windowsVerbatimArguments ?? false,
    }, {}, ownModule);
    return { status: result.status, signal: result.signal };
  },
  rethrowSignal: (signal) => rethrowSignal(signal),
};

/**
 * Re-raise `signal` on this process, returning the 128+N convention where the
 * re-raise cannot happen — Windows, where POSIX signals do not exist and
 * process.kill cannot deliver one (OCORE-5 Q2 A). `kill` is injectable so the
 * fallback is testable without terminating the test runner; on POSIX the
 * default kill ends this process before the return is reached.
 */
export function rethrowSignal(
  signal: NodeJS.Signals,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, sig) =>
    process.kill(pid, sig),
): number {
  try {
    kill(process.pid, signal);
  } catch {
    // Re-raising is not possible on this platform (Windows); fall through.
  }
  const number =
    (osConstants.signals as Record<string, number | undefined>)[signal] ?? 15;
  return 128 + number;
}

/**
 * The real installer seam: `packageRoot` is the directory containing `dist/`
 * (this file compiles to `dist/cli.js`), which detection matches against each
 * package manager's global prefix (DEC-330 D3 A).
 */
const defaultInstallerDeps: InstallerDeps & WaitingDeps = realInstallerDeps({
  packageRoot: join(__dirname, ".."),
});

/**
 * `opum update`'s own arguments, before anything starts (OCORE-95): `--help`
 * and `-h` print the help, any other argument is refused. Null means: update.
 */
export function updateArgs(args: readonly string[], io: CliIo): number | null {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    io.stdout.write(UPDATE_HELP);
    return 0;
  }
  if (args.length > 0) {
    io.stderr.write("opum: opum update takes no arguments.\nopum: usage: opum update\n");
    return 2;
  }
  return null;
}

/**
 * The `opum update` of the command: it waits for npm after Ctrl-C, so it answers later (OCORE-92).
 * OCORE-93: the PowerShell line ends the run when it printed an `opum` command and the
 * installed `opum` is a .cmd file; exit codes stay as they are. `isOpumCmd` is the
 * made-up-lookups seam for tests; the real one is {@link installedOpumIsCmd}.
 */
export async function runUpdate(
  args: readonly string[] = [],
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
  deps: LauncherDeps = defaultDeps,
  installer: InstallerDeps & WaitingDeps = defaultInstallerDeps,
  isOpumCmd: () => boolean = () => installedOpumIsCmd(installer.platform ?? process.platform, installer),
): Promise<number> {
  const asked = updateArgs(args, io);
  if (asked !== null) return asked;
  if (folderIsGone(io, deps)) return 1;
  const watched = watchOpum(io, installer.platform ?? process.platform, isOpumCmd);
  try {
    return await updateAllWaiting(watched, installer);
  } finally {
    watched.end();
  }
}

function folderIsGone(io: CliIo, deps: LauncherDeps): boolean {
  if (!deps.folderGone?.()) return false;
  io.stderr.write("opum: The current folder no longer exists. Change to another folder and try again.\n");
  return true;
}

/** `opum setup` can't run in a folder that is gone, its help can. Says why when it returns true. */
export function setupFolderGone(
  args: readonly string[],
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
  deps: LauncherDeps = defaultDeps,
): boolean {
  return !args.includes("--help") && !args.includes("-h") && folderIsGone(io, deps);
}

/**
 * Runs one `opum` invocation and returns its exit code. Reserved subcommands
 * (`list`, `add`, `update`, `remove`) are Core's and are never dispatched; every
 * other name runs `opum-<name>` from PATH, passing argv, the standard streams
 * and the exit code through unchanged (ADR section 2).
 */
export function main(
  argv: readonly string[],
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
  deps: LauncherDeps = defaultDeps,
  installer: InstallerDeps = defaultInstallerDeps,
): number {
  const [command, ...rest] = argv;
  if (!/^(--help|-h|--version|-v|update)$/.test(command ?? "") && folderIsGone(io, deps)) return 1;
  switch (command) {
    case undefined:
      return listModules(io, deps);
    case "--help":
    case "-h":
      io.stdout.write(USAGE);
      return 0;
    case "--version":
    case "-v":
      io.stdout.write(`${packageVersion()}\n`);
      return 0;
    case "list":
      return listInstalled(io, installer);
    case "add": {
      const [id, ...extra] = rest;
      if ((id === "--help" || id === "-h") && extra.length === 0) {
        io.stdout.write(ADD_HELP);
        return 0;
      }
      if (id === undefined || extra.length > 0) {
        io.stderr.write("opum: usage: opum add <module>\n");
        return 2;
      }
      return addModule(id, io, installer);
    }
    case "update": {
      const asked = updateArgs(rest, io);
      if (asked !== null) return asked;
      if (folderIsGone(io, deps)) return 1;
      return updateAll(io, installer);
    }
    case "setup":
      // Setup waits for answers and downloads, and this function answers at once (plan 3.2).
      io.stderr.write(NOT_FROM_MAIN);
      return 2;
    case "remove":
      io.stderr.write(
        "opum: 'remove' is not implemented in this build yet (post-1.0.0)\n",
      );
      return 2;
    default:
      return dispatch(command, rest, io, deps);
  }
}

function dispatch(
  name: string,
  args: readonly string[],
  io: CliIo,
  deps: LauncherDeps,
): number {
  const resolved = deps.resolve(name);
  if (!resolved) {
    const reason =
      deps.refused?.(name) ??
      `no module '${name}' (looked for opum-${name} on PATH); run 'opum list' to see installed modules`;
    io.stderr.write(`opum: ${reason}\n`);
    return 1;
  }
  try {
    const ownModule = KNOWN_MODULES.some(
      (module) => module.command === resolved.command,
    );
    const { status, signal } = deps.run(resolved.path, args, ownModule);
    if (signal !== null) return deps.rethrowSignal(signal);
    return status ?? 1;
  } catch (error) {
    if (!(error instanceof LaunchRefusedError)) throw error;
    io.stderr.write(`opum: ${error.message}\n`);
    return 1;
  }
}

/**
 * The bare listing and `opum list`: the Core-known modules first, then any
 * other `opum-*` command found on PATH under a separate heading (OCORE-5 AC3).
 * A known module counts as installed when either its command or its legacy
 * alias is on PATH (presence detection, never a version comparison).
 */
function listModules(io: CliIo, deps: LauncherDeps): number {
  const installed = deps.list();
  const knownCommands = new Set(KNOWN_MODULES.map((module) => module.command));
  const lines: string[] = ["Opum modules:"];

  for (const module of KNOWN_MODULES) {
    const detected = deps.detect(module.id);
    if (!detected) {
      lines.push(`  ${module.id} (${module.command})  not installed`);
    } else if (detected.legacy) {
      lines.push(
        `  ${module.id} (${module.command})  ${detected.path} (legacy ${detected.command})`,
      );
    } else {
      lines.push(`  ${module.id} (${module.command})  ${detected.path}`);
    }
  }

  const other = installed.filter((entry) => !knownCommands.has(entry.command));
  if (other.length > 0) {
    lines.push("");
    lines.push("Other opum-* commands on PATH:");
    for (const entry of other) lines.push(`  ${entry.command}  ${entry.path}`);
  }

  io.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}
