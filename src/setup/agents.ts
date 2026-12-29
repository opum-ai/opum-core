/**
 * The plugin commands of Claude Code and Codex, each with a time limit and a
 * second try. Both agents keep their own copy of the marketplace, and `add`
 * doesn't refresh one that is there, so the "marketplace" action adds it or
 * updates it; a marketplace named `opum` from another place is left alone.
 * Nothing here writes to the terminal.
 */
import { isAbsolute } from "node:path";

import { findExecutable, LaunchRefusedError, planLaunch, type LaunchEnv } from "../launcher/presence.js";
import { startProgramAsync, type AsyncStartResult } from "../launcher/start-program.js";
import type { ActionResult, AgentAction, AgentFound, AgentId, Agents, AgentState } from "./types.js";

export const AGENT_IDS: readonly AgentId[] = ["claude", "codex"];

const MARKETPLACE = "opum-ai/opum-marketplace";
/** One try of a command that may download. */
const LIMIT_MS = 180_000;
const LIST_LIMIT_MS = 60_000;
const VERSION_LIMIT_MS = 15_000;
const SLOW_MS = 15_000;

/** Ctrl-C, or another stop, ended a program. Setup starts nothing else. */
export class SetupStopped extends Error {}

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
    return Array.isArray(list) ? list.filter(isObject) : null;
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
  const paths = new Map<AgentId, string>();
  /** Where each agent's marketplace named `opum` was last seen to come from. */
  const seen = new Map<AgentId, AgentState["marketplace"]>();

  const call = async (command: string, args: readonly string[], limits: Parameters<Start>[2]): Promise<AsyncStartResult> => {
    const result = await start(command, args, limits);
    if (result.outcome === "stopped") throw new SetupStopped();
    return result;
  };

  /** Null when the list can't be read. */
  const marketplace = async (agent: AgentId, path: string): Promise<AgentState["marketplace"] | null> => {
    const known = entries(await call(path, ["plugin", "marketplace", "list", "--json"], { timeoutMs: LIST_LIMIT_MS }), "marketplaces");
    if (known === null) return null;
    const ours = known.find((entry) => entry["name"] === "opum");
    const where = ours === undefined ? "missing" : isOurs(ours) ? "added" : "elsewhere";
    seen.set(agent, where);
    return where;
  };

  const command = (agent: AgentId, action: AgentAction): string => {
    const args =
      action.kind === "plugin" ? installArgs(agent, action.name) : seen.get(agent) === "added" ? UPDATE[agent] : ADD;
    return [agent, ...args].join(" ");
  };

  const act = async (agent: AgentFound, action: AgentAction): Promise<ActionResult> => {
    const limits = { timeoutMs: LIMIT_MS, retry: true };
    let args: readonly string[];
    if (action.kind === "plugin") {
      if (seen.get(agent.id) === "elsewhere") return { kind: "elsewhere" };
      args = installArgs(agent.id, action.name);
    } else {
      const where = await marketplace(agent.id, agent.path);
      if (where === "elsewhere") return { kind: "elsewhere" };
      // With an unreadable list it may be there or not: add it, then update.
      if (where === null) await call(agent.path, ADD, limits);
      args = where === "missing" ? ADD : UPDATE[agent.id];
    }
    const result = await call(agent.path, args, limits);
    if (result.outcome === "done") return { kind: "done" };
    return { kind: result.outcome === "timed-out" ? "timed-out" : "failed", tries: result.tries };
  };

  return {
    async find() {
      const found: AgentFound[] = [];
      for (const id of AGENT_IDS) {
        const path = findExecutable(id, env);
        if (path === null) continue;
        paths.set(id, path);
        const answer = await call(path, ["--version"], { timeoutMs: VERSION_LIMIT_MS });
        const version = answer.outcome === "done" ? /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(answer.stdout) : null;
        found.push({ id, path, version: version?.[0] ?? null });
      }
      return found;
    },

    async state(agent) {
      const where = await marketplace(agent.id, agent.path);
      const list = entries(await call(agent.path, ["plugin", "list", "--json"], { timeoutMs: LIST_LIMIT_MS }), "installed");
      if (where === null) return null;
      const plugins: string[] = [];
      for (const entry of list ?? []) {
        const id = agent.id === "claude" ? entry["id"] : entry["pluginId"];
        // A plugin of one project is not installed for the user.
        if (entry["scope"] === "project" || entry["scope"] === "local") continue;
        if (typeof id === "string" && id.endsWith("@opum")) plugins.push(id.slice(0, -"@opum".length));
      }
      return { marketplace: where, plugins };
    },

    command,

    async run(agent, action, slow) {
      const timer = setTimeout(slow, options.slowAfterMs ?? SLOW_MS);
      try {
        return await act(agent, action);
      } catch (error) {
        if (error instanceof SetupStopped) return { kind: "stopped" };
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
