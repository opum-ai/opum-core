/**
 * The plugin commands of Claude Code and Codex, each with a time limit and a
 * second try. Both agents keep their own copy of the marketplace, and `add`
 * doesn't refresh one that is there, so the "marketplace" action adds it or
 * updates it. A marketplace named `opum` from another place is left alone, and
 * so is an agent whose list of marketplaces can't be read: it could be one.
 * Codex also updates installed plugins then, so the lists are compared.
 * Neither agent can stop at a question: they get no terminal, and Claude Code
 * runs ssh in batch mode.
 * Nothing here writes to the terminal.
 */
import { isAbsolute } from "node:path";

import { findExecutable, LaunchRefusedError, planLaunch, type LaunchEnv } from "../launcher/presence.js";
import { startProgramAsync, type AsyncStartResult } from "../launcher/start-program.js";
import type { ActionResult, AgentAction, AgentFound, AgentId, Agents, AgentState, Stopped } from "./types.js";

export const AGENT_IDS: readonly AgentId[] = ["claude", "codex"];

/** What a plugin name may look like before it reaches a command or the screen. */
export const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MARKETPLACE = "opum-ai/opum-marketplace";
/** One try of a command that may download. */
const LIMIT_MS = 180_000;
/** A list, and a marketplace update, which has one try: setup goes on without it. */
const LIST_LIMIT_MS = 60_000;
const VERSION_LIMIT_MS = 15_000;
const SLOW_MS = 15_000;

/** Thrown by a call here and turned into the result at find, state and run. */
const STOPPED: Stopped = { kind: "stopped" };

const unlessStopped = async <T>(work: () => Promise<T>): Promise<T | Stopped> => {
  try {
    return await work();
  } catch (error) {
    if (error === STOPPED) return STOPPED;
    throw error;
  }
};

/** Start a program: a full path, or a name found on PATH by the launcher's rules. */
export type Start = (
  command: string,
  args: readonly string[],
  limits: { readonly timeoutMs: number; readonly retry?: boolean },
) => Promise<AsyncStartResult>;

export interface ProgramOptions {
  /** Programs run in Core's own folder, so a project's settings can't redirect them. */
  readonly packageRoot: string;
  readonly env?: LaunchEnv;
  readonly start?: Start;
  /** After how long a plugin counts as slow; for tests. */
  readonly slowAfterMs?: number;
}

const failed = (error: string): AsyncStartResult => ({
  outcome: "failed",
  status: null,
  stdout: "",
  stderr: "",
  error,
  tries: 0,
  ending: "own",
});

export function programStarter({ packageRoot, env = {} }: ProgramOptions): Start {
  return async (command, args, limits) => {
    const found = isAbsolute(command) ? command : findExecutable(command, env);
    if (found === null) return failed(`'${command}' is not on PATH`);
    try {
      const plan = planLaunch(found, args, env);
      return await startProgramAsync(
        plan.file,
        plan.argv,
        { ...limits, cwd: packageRoot, windowsVerbatimArguments: plan.windowsVerbatimArguments ?? false },
        env,
      );
    } catch (error) {
      if (!(error instanceof LaunchRefusedError)) throw error;
      return failed(error.message);
    }
  };
}

const ADD = ["plugin", "marketplace", "add", MARKETPLACE];
const UPDATE: Readonly<Record<AgentId, readonly string[]>> = {
  claude: ["plugin", "marketplace", "update", "opum"],
  codex: ["plugin", "marketplace", "upgrade", "opum"],
};
const installArgs = (agent: AgentId, name: string): string[] => [
  "plugin",
  agent === "claude" ? "install" : "add",
  `${name}@opum`,
];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null;

/** The entries of a `list --json` answer, which is an array or holds one. */
function entries(result: AsyncStartResult, key: string): Json[] | null {
  if (result.outcome !== "done") return null;
  try {
    const answer: unknown = JSON.parse(result.stdout);
    const list: unknown = Array.isArray(answer) ? answer : isObject(answer) ? answer[key] : null;
    return Array.isArray(list) && list.every(isObject) ? list : null;
  } catch {
    return null;
  }
}

/** Claude names a GitHub repo or a URL; Codex names a URL. Either form may be ours. */
function isOurs(entry: Json): boolean {
  const source = isObject(entry["marketplaceSource"]) ? entry["marketplaceSource"]["source"] : (entry["repo"] ?? entry["url"]);
  if (typeof source !== "string") return false;
  const repo = source
    .replace(/^(https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/i, "")
    .replace(/(\.git)?\/?$/, "");
  return repo.toLowerCase() === MARKETPLACE;
}

export function createAgents(options: ProgramOptions): Agents {
  const env = options.env ?? {};
  const start = options.start ?? programStarter(options);
  /** Where each agent's marketplace named `opum` was last seen to come from. */
  const seen = new Map<AgentId, AgentState["marketplace"]>();

  const call = async (command: string, args: readonly string[], limits: Parameters<Start>[2]): Promise<AsyncStartResult> => {
    const result = await start(command, args, limits);
    if (result.outcome === "stopped") throw STOPPED;
    return result;
  };

  const marketplace = async (agent: AgentId, path: string): Promise<AgentState["marketplace"]> => {
    const known = entries(await call(path, ["plugin", "marketplace", "list", "--json"], { timeoutMs: LIST_LIMIT_MS }), "marketplaces");
    // An entry without a name could be `opum`, so such a list is not read.
    const names = known?.every((entry) => typeof entry["name"] === "string") === true;
    const ours = known?.find((entry) => entry["name"] === "opum");
    const where = !names ? "unreadable" : ours === undefined ? "missing" : isOurs(ours) ? "added" : "elsewhere";
    seen.set(agent, where);
    return where;
  };

  /** The installed plugins of `opum` with their versions; null when unreadable. */
  const installed = async (agent: AgentId, path: string): Promise<Map<string, unknown> | null> => {
    const list = entries(await call(path, ["plugin", "list", "--json"], { timeoutMs: LIST_LIMIT_MS }), "installed");
    if (list === null) return null;
    const plugins = new Map<string, unknown>();
    for (const entry of list) {
      const id = agent === "claude" ? entry["id"] : entry["pluginId"];
      // A plugin of one project is not installed for the user.
      if (entry["scope"] === "project" || entry["scope"] === "local") continue;
      if (typeof id !== "string" || !id.endsWith("@opum")) continue;
      const name = id.slice(0, -"@opum".length);
      if (PLUGIN_NAME.test(name)) plugins.set(name, entry["version"]);
    }
    return plugins;
  };

  const command = (agent: AgentId, action: AgentAction): string => {
    const args =
      action.kind === "plugin" ? installArgs(agent, action.name) : seen.get(agent) === "added" ? UPDATE[agent] : ADD;
    return [agent, ...args].join(" ");
  };

  /** What a finished call ends in; a stopped one throws before it gets here. */
  type CallOutcome =
    | { readonly kind: "done" }
    | { readonly kind: "failed"; readonly tries: number }
    | { readonly kind: "timed-out"; readonly tries: number };

  const outcome = (result: AsyncStartResult): CallOutcome =>
    result.outcome === "done"
      ? { kind: "done" }
      : { kind: result.outcome === "timed-out" ? "timed-out" : "failed", tries: result.tries };
  const download = { timeoutMs: LIMIT_MS, retry: true };

  const install = async (agent: AgentFound, name: string): Promise<ActionResult> => {
    const where = seen.get(agent.id) ?? (await marketplace(agent.id, agent.path));
    if (where === "elsewhere" || where === "unreadable") return { kind: where };
    return outcome(await call(agent.path, installArgs(agent.id, name), download));
  };

  /** Add the marketplace, or update the copy that is there. */
  const refresh = async (agent: AgentFound): Promise<ActionResult> => {
    const where = await marketplace(agent.id, agent.path);
    if (where === "elsewhere" || where === "unreadable") return { kind: where };
    if (where === "missing") {
      const added = outcome(await call(agent.path, ADD, download));
      if (added.kind === "done") return added;
      // The add can have taken despite its answer: the list is read again, and
      // only a marketplace that now shows ours lets the plugins go on (OCORE-95).
      const again = await marketplace(agent.id, agent.path);
      return again === "added"
        ? { kind: "done" }
        : { kind: "no-marketplace", timedOut: added.kind === "timed-out", tries: added.tries };
    }
    const before = await installed(agent.id, agent.path);
    const updated = outcome(await call(agent.path, UPDATE[agent.id], { timeoutMs: LIST_LIMIT_MS }));
    if (updated.kind !== "done") return updated;
    const after = await installed(agent.id, agent.path);
    const changed = [...(before ?? [])].some(([name, version]) => after?.has(name) && after.get(name) !== version);
    return { kind: "done", alsoUpdated: changed };
  };

  return {
    find: () =>
      unlessStopped(async () => {
        const agents: AgentFound[] = [];
        for (const id of AGENT_IDS) {
          const path = findExecutable(id, env);
          if (path === null) continue;
          const answer = await call(path, ["--version"], { timeoutMs: VERSION_LIMIT_MS });
          const version = answer.outcome === "done" ? /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(answer.stdout) : null;
          agents.push({ id, path, version: version?.[0] ?? null });
        }
        return { kind: "found" as const, agents };
      }),

    state: (agent) =>
      unlessStopped(async () => {
        const where = await marketplace(agent.id, agent.path);
        if (where === "unreadable") return { marketplace: where, plugins: [] };
        const plugins = await installed(agent.id, agent.path);
        return plugins === null ? null : { marketplace: where, plugins: [...plugins.keys()] };
      }),

    command,

    async run(agent, action, slow) {
      const timer = setTimeout(slow, options.slowAfterMs ?? SLOW_MS);
      try {
        return await unlessStopped(() => (action.kind === "plugin" ? install(agent, action.name) : refresh(agent)));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
