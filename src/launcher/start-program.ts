/**
 * Which programs may start, and the one place Core starts them.
 *
 * Nothing starts from the project: the nearest folder with `.git`, from the
 * start folder upwards and below home, or else the start folder itself. Started
 * in home, above it or in the root of a disk, only what lies directly in the
 * start folder stays out. The `node_modules/.bin` of the start folder and of
 * every folder above it stays out too. Every step on the way to a program
 * counts, by its real path: linked folders, links and the files a command file
 * names. Without a start folder nothing starts. An `opum` installed in the
 * project may start our other packages installed there.
 */
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  join,
  parse,
  resolve,
  sep,
  win32,
} from "node:path";

import type { PresenceEnv } from "./presence.js";

/** A lookup's environment, with what the rule reads; the defaults are the real ones. */
export interface LookupEnv extends PresenceEnv {
  /** The folder the program was started in. */
  readonly startFolder?: string | undefined;
  readonly home?: string | undefined;
  /** The folder of the running package. */
  readonly selfRoot?: string | undefined;
  /**
   * Extra environment variables for the started program, over what it
   * inherits (an install's `npm_config_force=false`, for example). Never
   * PATH: the child gets only the allowed folders.
   */
  readonly extraEnv?: Readonly<NodeJS.ProcessEnv> | undefined;
}

/** The program to start or, when no hit may start, the folder of the first hit. */
export interface Lookup {
  readonly path: string | null;
  readonly refusedIn: string | null;
}

/** The files a command file names; relative names begin at the start folder. */
export type NamedFiles = (file: string, startFolder: string) => readonly string[];

/** Hands the PATH as `opum` received it on to our own modules; no lookup reads it. */
const ORIGINAL_PATH = "OPUM_ORIGINAL_PATH";

/** Links on one way, and files behind one command file, are followed this far. */
const MOST_STEPS = 40;

const WINDOWS = process.platform === "win32";
const OWN_ROOT = join(__dirname, "..", "..");
const STARTED_IN = currentFolder();

function currentFolder(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/** The home folder; the root of the disk for a user without one. */
export function ownHome(): string {
  try {
    return homedir();
  } catch {
    return parse(OWN_ROOT).root;
  }
}

function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function spelled(path: string): string {
  return WINDOWS ? path.toLowerCase() : path;
}

function isInside(path: string, folder: string): boolean {
  const outer = spelled(folder.endsWith(sep) ? folder : folder + sep);
  return spelled(path + sep).startsWith(outer);
}

interface Rule {
  readonly start: string;
  /** Null when only what lies directly in the start folder stays out. */
  readonly project: string | null;
  /** The project and the `.bin` folders: everything in them stays out. */
  readonly closed: readonly string[];
}

/** The rule for this start folder, or null when the folder is gone. */
function startRule(env: LookupEnv): Rule | null {
  const given = env.startFolder ?? STARTED_IN;
  const start = given === undefined ? null : realPath(given);
  if (start === null) return null;
  const home = realPath(env.home ?? ownHome());
  const reachesHome = (folder: string): boolean =>
    home !== null && isInside(home, folder);

  const closed: string[] = [];
  let repository: string | null = null;
  for (let folder = start; ; folder = dirname(folder)) {
    const bin = realPath(join(folder, "node_modules", ".bin"));
    if (bin !== null) closed.push(bin);
    if (repository === null && existsSync(join(folder, ".git"))) repository = folder;
    if (dirname(folder) === folder) break;
  }

  if (reachesHome(start) || dirname(start) === start)
    return { start, project: null, closed };
  const project = repository !== null && !reachesHome(repository) ? repository : start;
  return { start, project, closed: [project, ...closed] };
}

/** True when the start folder can't be read or no longer exists. */
export function startFolderGone(env: LookupEnv = {}): boolean {
  return startRule(env) === null;
}

/** Judges each link on the way to a program or a PATH folder, and its end. */
function allowed(path: string, rule: Rule, program: boolean): boolean {
  const mayHold = (folder: string, last: boolean): boolean => {
    const real = realPath(folder);
    if (real === null || rule.closed.some((out) => isInside(real, out))) return false;
    return !last || rule.project !== null || spelled(real) !== spelled(rule.start);
  };
  const separators = WINDOWS ? /[\\/]/ : "/";
  let at = parse(path).root;
  const rest = path.slice(at.length).split(separators);
  for (let links = 0; rest.length > 0; ) {
    const next = resolve(at, rest.shift() ?? "");
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = next;
        continue;
      }
      target = readlinkSync(next);
    } catch {
      return false;
    }
    if (++links > MOST_STEPS || !mayHold(at, program && rest.length === 0)) return false;
    const { root } = parse(target);
    at = resolve(at, root);
    rest.unshift(...target.slice(root.length).split(separators));
  }
  return mayHold(program ? dirname(at) : at, true);
}

/** Judges a file and all files that command files on the way name. */
function mayStart(file: string, rule: Rule, namedIn: NamedFiles): boolean {
  const steps = new Set([file]);
  for (const step of steps) {
    if (steps.size > MOST_STEPS || !allowed(step, rule, true)) return false;
    for (const named of namedIn(step, rule.start)) steps.add(named);
  }
  return true;
}

export function mayStartFile(
  file: string,
  namedIn: NamedFiles,
  env: LookupEnv,
): boolean {
  const rule = startRule(env);
  return rule !== null && mayStart(file, rule, namedIn);
}

/** The absolute PATH folders; on Windows those with a drive or a share. */
function absoluteFolders(env: LookupEnv): string[] {
  const entries = (env.path ?? process.env.PATH ?? "").split(delimiter);
  if (!WINDOWS) return entries.filter((entry) => entry.startsWith("/"));
  return entries
    .map((entry) => entry.replace(/^"(.*)"$/, "$1"))
    .filter((entry) => /^([a-z]:[\\/]|[\\/]{2})/i.test(entry));
}

/** The PATH folders a program may come from. */
export function allowedFolders(env: LookupEnv): string[] {
  const rule = startRule(env);
  if (rule === null) return [];
  return absoluteFolders(env).filter((folder) => allowed(folder, rule, false));
}

/** Find the first of `names` on PATH that may start. */
export function lookupFile(
  names: readonly string[],
  isProgram: (file: string) => boolean,
  namedIn: NamedFiles,
  env: LookupEnv,
): Lookup {
  const rule = startRule(env);
  if (rule === null) return { path: null, refusedIn: null };
  let refusedIn: string | null = null;
  for (const folder of absoluteFolders(env))
    for (const name of names) {
      const file = join(folder, name);
      if (!isProgram(file)) continue;
      if (mayStart(file, rule, namedIn)) return { path: file, refusedIn: null };
      refusedIn ??= dirname(file);
    }
  return { path: null, refusedIn };
}

/**
 * The script of `@opum-ai/<name>` for `opum-<name>`, from a `node_modules`
 * between the running package and the project it is installed in.
 */
export function partnerProgram(command: string, env: LookupEnv): string | null {
  const id = /^opum-([a-z0-9][a-z0-9-]*)$/.exec(command)?.[1];
  const project = startRule(env)?.project;
  const self = realPath(env.selfRoot ?? OWN_ROOT);
  if (id === undefined || !project || self === null) return null;
  for (
    let folder = dirname(self);
    folder !== project && isInside(folder, project);
    folder = dirname(folder)
  ) {
    if (basename(folder) !== "node_modules") continue;
    const script = packageScript(folder, `@opum-ai/${id}`, command);
    if (script !== null) return script;
  }
  return null;
}

function packageScript(modules: string, name: string, command: string): string | null {
  try {
    const root = realpathSync.native(join(modules, name));
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      name?: unknown;
      bin?: Record<string, string>;
    };
    const bin = manifest.bin?.[command];
    if (manifest.name !== name || bin === undefined) return null;
    const script = realpathSync.native(join(root, bin));
    return isInside(script, root) ? script : null;
  } catch {
    return null;
  }
}

/**
 * The environment of a started program: PATH holds only allowed folders. Our
 * own modules also get the PATH as received, which keeps the user's PATH for
 * hooks.
 */
export function childEnvironment(
  env: LookupEnv,
  ownModule: boolean,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // One of our own variables replaces every spelling of its name: npm reads
  // NPM_CONFIG_FORCE too, and on Windows both are the same variable.
  const ours = new Set(Object.keys(env.extraEnv ?? {}).map((key) => key.toLowerCase()));
  const result: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(base).filter(([key]) => !ours.has(key.toLowerCase()))),
    ...env.extraEnv,
  };
  const names = Object.keys(base).filter(
    (key) => (WINDOWS ? key.toUpperCase() : key) === "PATH",
  );
  const received = names[0] === undefined ? undefined : base[names[0]];
  for (const key of [...names, ORIGINAL_PATH]) delete result[key];
  if (received !== undefined)
    result.PATH = allowedFolders({ ...env, path: received }).join(delimiter);
  // An empty one counts as not set.
  const original = base[ORIGINAL_PATH] || received;
  if (ownModule && original !== undefined) result[ORIGINAL_PATH] = original;
  // cmd.exe then finds a bare name on PATH only.
  if (WINDOWS) result.NoDefaultCurrentDirectoryInExePath = "1";
  return result;
}

/** Core starts programs only here. `file` comes from a lookup or a launch plan. */
export function startProgram(
  file: string,
  argv: readonly string[],
  options: Omit<SpawnSyncOptionsWithStringEncoding, "env" | "encoding">,
  env: LookupEnv,
  ownModule = false,
): SpawnSyncReturns<string> {
  return spawnSync(file, [...argv], {
    ...options,
    encoding: "utf8",
    env: childEnvironment(env, ownModule),
  });
}

interface CommonStartOptions {
  readonly cwd: string;
  /** The program's output goes to the user instead of into the result. */
  readonly show?: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

/** A start with a time limit: at the limit or a stop the program is ended. */
export interface LimitedStartOptions extends CommonStartOptions {
  /** The limit of one try. */
  readonly timeoutMs: number;
  /** Try once more after a failure or the limit. */
  readonly retry?: boolean;
  /** How long a program may take to end before it is forced. */
  readonly graceMs?: number;
  readonly neverForce?: undefined;
}

/**
 * For a program that leaves a broken install behind when it is forced to end,
 * such as `npm install`. No time limit and no retry. The first Ctrl-C asks it
 * once and waits as long as it takes; only a second one, a second or more
 * later, forces. A closed terminal asks nothing and forces nothing, and neither
 * does Core's own exit.
 *
 * The caller waits until the program has ended, and keeps no readline open
 * meanwhile: on Windows the program then gets no Ctrl-C, and it is ended when
 * Core exits.
 */
export interface UnforcedStartOptions extends CommonStartOptions {
  readonly neverForce: NeverForce;
  readonly timeoutMs?: never;
  readonly retry?: never;
  readonly graceMs?: never;
}

export interface NeverForce {
  /** At the first press. On Windows nothing is sent: the console's Ctrl-C reaches the program. */
  readonly onFirstPress?: () => void;
  /** Once, if the program still runs after {@link stillWorkingMs} and nobody pressed. */
  readonly onStillWorking?: () => void;
  /** 15 s when left out. */
  readonly stillWorkingMs?: number;
}

export type AsyncStartOptions = LimitedStartOptions | UnforcedStartOptions;

/** The last try. With "stopped" the caller ends too, and starts nothing else. */
export interface AsyncStartResult {
  readonly outcome: "done" | "failed" | "timed-out" | "stopped";
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  readonly signal?: NodeJS.Signals;
  /** By itself, after being asked (a press or the limit), or by force. */
  readonly ending: "own" | "asked" | "forced";
  readonly tries: number;
}

/** Captured output is kept up to this length, from its end. */
const MOST_OUTPUT = 1 << 20;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
/** One Ctrl-C arrives twice under `npm exec`: from the terminal and from npm. */
const SAME_SIGNAL_MS = 1_000;

/** Windows ends a program and its children with taskkill, by its full path. */
export function windowsTreeKill(
  pid: number,
  systemRoot: string | undefined,
): { readonly file: string; readonly argv: readonly string[] } {
  const root = /^[a-z]:[\\/]/i.test(systemRoot ?? "") ? (systemRoot as string) : "C:\\Windows";
  return {
    file: win32.join(root, "System32", "taskkill.exe"),
    argv: ["/T", "/F", "/PID", String(pid)],
  };
}

/** One started program with its children. Nothing is signalled once it is gone. */
function processTree(child: ChildProcess) {
  const pid = child.pid;
  let gone = pid === undefined || pid <= 1;
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  // macOS and Linux: the program leads its own process group. While the group
  // has a member, its number can't name another process.
  const group = (signal: NodeJS.Signals | 0): void => {
    if (gone) return;
    try {
      process.kill(-(pid as number), signal);
    } catch (error) {
      gone = (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  return {
    end(force: boolean): void {
      if (!WINDOWS) group(force ? "SIGKILL" : "SIGTERM");
      else if (!gone && !exited()) {
        const kill = windowsTreeKill(pid as number, process.env.SystemRoot);
        spawnSync(kill.file, [...kill.argv], { stdio: "ignore", timeout: 30_000 });
      }
      // The program itself, should it have left its group or taskkill failed.
      if (force) child.kill("SIGKILL");
    },
    gone(): boolean {
      if (WINDOWS) return gone || exited();
      group(0);
      return gone;
    },
  };
}

async function until(done: () => boolean, ms: number): Promise<void> {
  const last = Date.now() + ms;
  while (!done() && Date.now() < last)
    await new Promise((later) => setTimeout(later, 20));
}

/** The calls under way, each able to stop its program. */
const calls = new Set<(signal: NodeJS.Signals | "exit") => void>();
const onSignal = (signal: NodeJS.Signals): void => calls.forEach((stop) => stop(signal));
const onExit = (): void => calls.forEach((stop) => stop("exit"));

/** A program in its own group gets no Ctrl-C from the terminal; Core passes it on. */
function listen(on: boolean): void {
  const change = on ? "on" : "off";
  for (const signal of STOP_SIGNALS) process[change](signal, onSignal);
  process[change]("exit", onExit);
}

/**
 * Start a program without waiting, with the same rules as {@link startProgram}.
 * It gets no input. When this returns, the program and its children are ended.
 * One exception: with `neverForce`, what a program that ended by itself leaves
 * behind is left running.
 */
export async function startProgramAsync(
  file: string,
  argv: readonly string[],
  options: AsyncStartOptions,
  env: LookupEnv,
  ownModule = false,
): Promise<AsyncStartResult> {
  const never = options.neverForce;
  const grace = options.graceMs ?? 5_000;
  const childEnv = { ...childEnvironment(env, ownModule), GIT_TERMINAL_PROMPT: "0" };
  let stoppedBy: NodeJS.Signals | undefined;
  let stoppedAt = 0;
  let endNow: ((force: boolean) => void) | undefined;
  const stop = (signal: NodeJS.Signals | "exit"): void => {
    if (signal === "exit") return never ? undefined : endNow?.(true);
    stoppedBy ??= signal;
    // A closed terminal is no press.
    if (never && signal === "SIGHUP") return;
    // A second signal, given later, doesn't wait.
    const first = stoppedAt === 0;
    if (!first && Date.now() - stoppedAt < SAME_SIGNAL_MS) return;
    if (!first) return endNow?.(true);
    stoppedAt = Date.now();
    if (!never) return endNow?.(false);
    // Windows ends a program only by force; the console's Ctrl-C does the asking.
    if (!WINDOWS) endNow?.(false);
    never.onFirstPress?.();
  };

  // Opened now, while the terminal is there. Node first touches them when a child
  // ends; opening a closed terminal then never returns, and Core never ends.
  void process.stdout;
  void process.stderr;

  const attempt = async (tries: number): Promise<AsyncStartResult> => {
    const output = { stdout: "", stderr: "" };
    const failed = (error: unknown): AsyncStartResult => ({
      outcome: "failed",
      status: null,
      ...output,
      ending: "own",
      error: (error as Error).message,
      tries,
    });
    let child: ChildProcess;
    try {
      child = spawn(file, [...argv], {
        cwd: options.cwd,
        env: childEnv,
        stdio: options.show ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
        // Not detached on Windows: the program gets the console's first Ctrl-C
        // itself. Measured in a pseudo console with npm 10.9.9 and 12.2.3, x64
        // and arm64: after it npm rolls a stalled update back and the old
        // version runs; `taskkill /T /F` leaves both commands broken.
        detached: !WINDOWS,
        windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
      });
    } catch (error) {
      return failed(error);
    }
    for (const name of ["stdout", "stderr"] as const)
      child[name]?.setEncoding("utf8").on("data", (chunk: string) => {
        output[name] = (output[name] + chunk).slice(-MOST_OUTPUT);
      });
    let closed = false;
    child.once("close", () => (closed = true));

    const tree = processTree(child);
    let forceTimer: NodeJS.Timeout | undefined;
    let asked = false;
    let forced = false;
    // Asked once: npm stops rolling back when it is asked a second time.
    const end = (force: boolean): void => {
      if (!force && asked) return;
      if (force && !tree.gone()) forced = true;
      tree.end(force);
      if (force) return;
      asked = true;
      if (!never) forceTimer = setTimeout(() => end(true), grace);
    };
    endNow = end;
    let timedOut = false;
    const limit = never
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          end(false);
        }, options.timeoutMs);
    const working = never?.onStillWorking
      ? setTimeout(() => {
          if (stoppedBy === undefined) never.onStillWorking?.();
        }, never.stillWorkingMs ?? 15_000)
      : undefined;

    const startError = await new Promise<Error | null>((settle) => {
      child.once("exit", () => settle(null));
      child.on("error", (error) => child.pid === undefined && settle(error));
    });
    clearTimeout(limit);
    clearTimeout(working);
    const wasAsked = asked || stoppedAt !== 0;
    if (!never) {
      // Whatever the program leaves behind ends with it.
      if (!tree.gone()) end(false);
      await until(() => tree.gone(), 2 * grace);
    } else if (asked || forced) {
      // A wrapper can end before the program it started has tidied up.
      await until(() => forced || tree.gone(), Infinity);
      if (forced) await until(() => tree.gone(), 2 * grace);
    }
    clearTimeout(forceTimer);
    endNow = undefined;
    // A process that left the group may still hold the output open.
    await until(() => closed, 1_000);
    child.stdout?.destroy();
    child.stderr?.destroy();

    if (startError !== null) return failed(startError);
    const status = child.exitCode;
    const outcome = timedOut ? "timed-out" : status === 0 ? "done" : "failed";
    const ending = forced ? "forced" : wasAsked ? "asked" : "own";
    return { outcome, status, ...output, ending, tries };
  };

  if (calls.size === 0) listen(true);
  calls.add(stop);
  try {
    let result = await attempt(1);
    if (!never && options.retry && result.outcome !== "done" && stoppedBy === undefined)
      result = await attempt(2);
    return stoppedBy === undefined
      ? result
      : { ...result, outcome: "stopped", signal: stoppedBy };
  } finally {
    calls.delete(stop);
    if (calls.size === 0) listen(false);
  }
}
