import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";

import {
  detectModulePresence,
  listOpumCommandsOnPath,
  resolveLauncherCommand,
  type DetectedCommand,
  type ResolvedCommand,
} from "./launcher/presence.js";
import { KNOWN_MODULES } from "./modules/known-modules.js";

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
  /** Run the module, inheriting the standard streams; report how it ended. */
  run(path: string, args: readonly string[]): {
    status: number | null;
    signal: NodeJS.Signals | null;
  };
  /** Re-raise a signal on this process; returns the 128+N fallback if it cannot terminate. */
  rethrowSignal(signal: NodeJS.Signals): number;
}

const USAGE = `Usage: opum <command> [options]
       opum <name> [args...]

Commands:
  list             List installed modules
  add <module>     Install a module
  update           Move installed modules to one version together

Options:
  --version        Print the version
  --help           Print this help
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
  run: (path, args) => {
    // On Windows a module command resolves to an npm .cmd/.bat shim, which only
    // spawns through the command shell; POSIX spawns the executable directly.
    const result =
      process.platform === "win32"
        ? spawnSync(path, [...args], { stdio: "inherit", shell: true })
        : spawnSync(path, [...args], { stdio: "inherit" });
    return { status: result.status, signal: result.signal };
  },
  rethrowSignal: (signal) => {
    try {
      process.kill(process.pid, signal);
    } catch {
      // Re-raising this signal is not possible on this platform (Windows);
      // fall through to the 128+N convention.
    }
    const number =
      (osConstants.signals as Record<string, number | undefined>)[signal] ?? 15;
    return 128 + number;
  },
};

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
): number {
  const [command, ...rest] = argv;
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
      return listModules(io, deps);
    case "add":
    case "update":
    case "remove":
      io.stderr.write(`opum: '${command}' is not implemented in this build yet\n`);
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
    io.stderr.write(
      `opum: no module '${name}' (looked for opum-${name} on PATH); run 'opum list' to see installed modules\n`,
    );
    return 1;
  }
  const { status, signal } = deps.run(resolved.path, args);
  if (signal !== null) return deps.rethrowSignal(signal);
  return status ?? 1;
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
