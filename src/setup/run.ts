/**
 * `opum setup` (plan section 2): check, ask, plan, install, say what happened.
 * The terminal is read by questions.ts and the agents are driven by agents.ts
 * and skills.ts; this file puts them together and prints.
 */
import { installCommandName, isBelowInstallFloor, outOfStep, planAdd, realInstallerDeps, type InstallerDeps } from "../installer/install.js";
import { KNOWN_MODULES } from "../modules/known-modules.js";
import { managerExecutable, type ManagerEnv } from "../installer/package-manager.js";
import { exitCodes } from "../contract/exit-codes.js";
import { LaunchRefusedError, planLaunch } from "../launcher/presence.js";
import { startProgramAsync, type AsyncStartResult } from "../launcher/start-program.js";
import { createAgents } from "./agents.js";
import { bunSuffices, packageName, PRODUCT_ORDER, realProbe, runChecks } from "./checks.js";
import { parseOptions } from "./options.js";
import { makePlan, PRODUCT_PLUGINS } from "./plan.js";
import { openQuestions } from "./questions.js";
import { createSkillReader } from "./skills.js";
import * as texts from "./texts.js";
import type { AgentId, Facts, OtherTool, Plan, ProductId, SetupDeps, SetupIo, SetupOptions, Skill, SkillList, Step } from "./types.js";

/** Ctrl-C (plan 2.13). */
export const STOPPED = 130;
const INSTALL_MS = 10 * 60_000;
/** The limit agents.ts gives one try of a plugin. */
const PLUGIN_MINUTES = 3;

type AgentStep = Extract<Step, { kind: "agent" }>;
type SkillsRead = Extract<SkillList, { kind: "read" }>;

interface Selection {
  readonly products: ProductId[];
  readonly skills: Skill[];
  installBun: boolean;
  /** Tracker was left out for want of Bun, and another tool's command is still to be named. */
  bunless: boolean;
  /** Lines under `Not installed`. */
  readonly missing: string[];
}

export async function runSetup(argv: readonly string[], io: SetupIo, deps: SetupDeps): Promise<number> {
  const say = (text: string): void => void io.stdout.write(text);
  const complain = (text: string, code: number): number => {
    io.stderr.write(text);
    return code;
  };
  const parsed = parseOptions(argv);
  if (!parsed.ok) return complain(parsed.message, exitCodes.usage);
  const { options } = parsed;
  if (options.help) {
    say(texts.HELP);
    return exitCodes.success;
  }
  const ask = !options.yes && io.terminal;
  if (!ask && !options.yes && !options.dryRun) return complain(texts.NO_TERMINAL, exitCodes.usage);

  const checked = await runChecks(deps, { agents: options.agents?.length !== 0 });
  if (!checked.ok) return complain(checked.message, exitCodes.validationOrDrift);
  const { facts } = checked;
  const absent = options.agents?.find((id) => !facts.agents.some((agent) => agent.id === id));
  if (absent !== undefined) return complain(texts.agentNotFound(absent), exitCodes.usage);
  const agents = facts.agents.map((agent) => agent.id).filter((id) => options.agents?.includes(id) ?? true);

  // The list is read only when something may be chosen from it.
  const wanted = agents.length > 0 && (options.skills === null ? ask : options.skills.length > 0);
  const list = wanted ? await deps.readSkills() : null;
  const refusal = wrongSkill(options, list, agents);
  if (refusal !== null) return complain(refusal, exitCodes.usage);

  say(options.dryRun ? texts.DRY_RUN_TITLE : header(facts));
  const chosen = await choose(options, ask, facts, agents, list, deps, say);
  if (chosen === null) {
    say(texts.stoppedAtQuestion(facts.coreVersion));
    return STOPPED;
  }
  // After one unread answer no further product is looked up: each could take minutes.
  let unread = false;
  const installer: InstallerDeps = {
    ...deps.installer,
    versionInfo: (...query) => {
      const info = deps.installer.versionInfo(...query);
      unread ||= info === null;
      return info;
    },
  };
  const plan = makePlan(facts, { ...chosen, agents }, (id) =>
    unread ? { ok: false, exitCode: 1 } : planAdd(id, io, installer),
  );
  if (plan.outOfStep.length > 0) {
    const members = plan.outOfStep.map(({ id }) => KNOWN_MODULES.find((module) => module.id === id) as (typeof KNOWN_MODULES)[number]);
    io.stderr.write(outOfStep(members, plan.outOfStep.map(({ version }) => version)));
  }
  const manager = facts.manager.usable ? facts.manager.name : null;
  for (const id of plan.refused) chosen.missing.push(texts.notInstalled(`Opum ${texts.PRODUCT_NAMES[id]}`, texts.versionRefused, `opum add ${id}`));

  if (!facts.manager.usable) otherTool(facts.manager.name, facts, chosen, deps, (text) => void io.stderr.write(text), say);
  if (options.dryRun) {
    say(dryRun(facts, plan, deps));
    return plan.refused.length === 0 ? exitCodes.success : exitCodes.validationOrDrift;
  }

  // Planned before anything runs: the npm question blocks.
  const installs = plan.steps.flatMap((step) =>
    step.kind === "agent" || manager === null
      ? []
      : [{ step, start: deps.prepareInstall(step.kind === "bun" ? "npm" : manager, step.args) }],
  );
  if (ask && plan.steps.length > 0) say("\n");
  const done: string[] = [];
  /** Plugins of products that did not install. */
  const without = new Set<string>();
  let bunMissing = false;
  for (const { step, start } of installs) {
    const name = step.kind === "bun" ? "Bun" : `Opum ${texts.PRODUCT_NAMES[step.id]}`;
    const command = step.kind === "bun" ? `${texts.npmCommand(facts.system.platform)} ${step.args.join(" ")}` : `opum add ${step.id}`;
    if (step.kind === "product" && step.id === "tracker" && bunMissing) {
      chosen.missing.push(texts.notInstalled(name, texts.needsBun, command));
      continue;
    }
    say(texts.installing(name));
    const result = await start();
    if (result.outcome === "stopped") {
      say(`\n${texts.stoppedWhileInstalling([`Opum Core ${facts.coreVersion}`, ...done], name)}`);
      return STOPPED;
    }
    if (result.outcome === "done") {
      say(step.kind === "product" ? `${step.version}\n` : texts.DONE_STEP);
      done.push(step.kind === "bun" ? "Bun" : texts.PRODUCT_NAMES[step.id]);
    } else {
      say("\n");
      io.stderr.write(`${result.stdout}${result.stderr}${result.error === undefined ? "" : `${result.error}\n`}`);
      chosen.missing.push(texts.notInstalled(name, texts.managerFailed(step.kind === "bun" ? "npm" : (manager as "npm" | "bun")), command));
      bunMissing ||= step.kind === "bun";
      if (step.kind === "product") without.add(PRODUCT_PLUGINS[step.id] ?? "");
    }
  }

  // The agents side by side; within one, one plugin after another.
  const outcomes = new Map<AgentId, string[]>();
  let stopped: string | null = null;
  await Promise.all(
    agents.map(async (id) => {
      const agent = facts.agents.find((found) => found.id === id) as Facts["agents"][number];
      const steps = plan.steps.filter(
        (step): step is AgentStep =>
          step.kind === "agent" && step.agent === id && !(step.action.kind === "plugin" && without.has(step.action.name)),
      );
      let marketplaceFailed: string | null = null;
      for (const { action } of steps) {
        if (stopped !== null) return;
        const label = action.kind === "plugin" ? action.name : "marketplace";
        const again = deps.agents.command(id, action);
        if (marketplaceFailed !== null) {
          chosen.missing.push(texts.notInstalled(texts.pluginIn(label, id), marketplaceFailed, again));
          continue;
        }
        const result = await deps.agents.run(agent, action, () => say(`${texts.agentStep(id, label)}${texts.STILL_DOWNLOADING.trim()}\n`));
        if (result.kind === "stopped") {
          stopped ??= texts.pluginIn(label, id);
          return;
        }
        if (result.kind === "done") {
          if (action.kind !== "plugin") continue;
          say(`${texts.agentStep(id, label)}${texts.DONE_STEP}`);
          outcomes.set(id, [...(outcomes.get(id) ?? []), action.name]);
          continue;
        }
        const why =
          result.kind === "timed-out"
            ? texts.noAnswer(PLUGIN_MINUTES, result.tries)
            : result.kind === "failed"
              ? texts.agentFailed(id, result.tries)
              : texts.marketplaceElsewhere;
        if (action.kind === "marketplace") marketplaceFailed = why;
        else chosen.missing.push(texts.notInstalled(texts.pluginIn(label, id), why, again));
      }
    }),
  );
  if (stopped !== null) {
    say(texts.stoppedWhileInstalling([`Opum Core ${facts.coreVersion}`, ...done], stopped));
    return STOPPED;
  }
  for (const id of agents) {
    if (facts.states[id]?.marketplace !== "elsewhere") continue;
    for (const name of [...chosen.products.flatMap((product) => PRODUCT_PLUGINS[product] ?? []), ...chosen.skills.filter((skill) => skill.agents.includes(id)).map((skill) => skill.name)])
      chosen.missing.push(texts.notInstalled(texts.pluginIn(name, id), texts.marketplaceElsewhere, deps.agents.command(id, { kind: "plugin", name })));
  }

  say(lastScreen(options, facts, agents, chosen, done, outcomes, list));
  return chosen.missing.length === 0 ? exitCodes.success : exitCodes.validationOrDrift;
}

/** `--skills` names that can't be chosen end with exit 2, before anything changes. */
function wrongSkill(options: SetupOptions, list: SkillList | null, agents: readonly AgentId[]): string | null {
  if (list?.kind !== "read" || !Array.isArray(options.skills)) return null;
  const offered = list.skills.filter((skill) => !skill.held).map((skill) => skill.name);
  for (const name of options.skills) {
    const skill = list.skills.find((candidate) => candidate.name === name);
    if (skill === undefined) return texts.unknownSkill(name, offered);
    if (skill.held) return texts.skillHeld(name);
    if (!skill.agents.some((id) => agents.includes(id)))
      return texts.skillForOneAgent(name, skill.agents[0] as AgentId, agents[0] as AgentId);
  }
  return null;
}

function header(facts: Facts): string {
  const { system, manager } = facts;
  return (
    texts.TITLE +
    texts.checked(system.os, system.arch, system.nodeVersion, manager.name, manager.usable ? manager.version : "", facts.gitVersion) +
    texts.found(facts.agents) +
    texts.core(facts.coreVersion)
  );
}

/** The products and skills, from the options or the answers. Null when stopped. */
async function choose(
  options: SetupOptions,
  ask: boolean,
  facts: Facts,
  agents: readonly AgentId[],
  list: SkillList | null,
  deps: SetupDeps,
  say: (text: string) => void,
): Promise<Selection | null> {
  const chosen: Selection = { products: [], skills: [], installBun: false, bunless: false, missing: [] };
  const questions = ask ? deps.openQuestions() : null;
  try {
    for (const id of PRODUCT_ORDER) {
      const state = facts.products.find((product) => product.id === id) as Facts["products"][number];
      if (options.products !== null && !options.products.includes(id)) continue;
      // `--dry-run` lists what is there under "Already right".
      if (!options.dryRun) say(productLine(state));
      let wanted = true;
      if (state.kind === "missing" && options.products === null && questions !== null) {
        const answer = await questions.confirm(texts.PRODUCT_QUESTIONS[id]);
        if (answer === null) return null;
        wanted = answer;
      }
      if (wanted) chosen.products.push(id);
    }

    const tracker = facts.products.find((product) => product.id === "tracker");
    if (chosen.products.includes("tracker") && tracker?.kind === "missing" && !bunSuffices(facts.bunVersion)) {
      // Setup installs Bun only with a manager it can use.
      const asked = facts.manager.usable ? questions : null;
      const answer = asked === null ? false : await asked.confirm(texts.bunQuestion(facts.bunVersion));
      if (answer === null) return null;
      chosen.installBun = answer;
      if (!answer) {
        chosen.products.splice(chosen.products.indexOf("tracker"), 1);
        const platform = facts.system.platform;
        // Asked for by name, it counts as missing; else it was never asked for.
        if (!facts.manager.usable) chosen.bunless = true;
        else if (options.products !== null)
          chosen.missing.push(texts.notInstalled("Opum Tracker", texts.needsBun, `${texts.npmCommand(platform)} ${texts.BUN_INSTALL_ARGS.join(" ")}\n    opum add tracker`));
        else say(asked === null ? texts.bunLeftOut(platform) : texts.bunRefused(platform));
      }
    }

    if (Array.isArray(options.skills) || options.skills === "all") {
      if (list?.kind === "read") {
        const usable = list.skills.filter((skill) => !skill.held && skill.agents.some((id) => agents.includes(id)));
        const named = options.skills;
        chosen.skills.push(...(named === "all" ? usable : usable.filter((skill) => named.includes(skill.name))));
      } else {
        // Without the list only the names given can be reported; without an agent, `all` is nothing.
        const why = list === null ? texts.noAgentForIt : texts.skillsUnread;
        const names = Array.isArray(options.skills) ? options.skills : list === null ? [] : ["all"];
        for (const name of names) chosen.missing.push(texts.notInstalled(name, why, `opum setup --skills ${name}`));
      }
      if (list !== null && list.kind !== "read") say(unreadable(list, facts));
    } else if (questions !== null && list !== null) {
      if (list.kind !== "read") say(unreadable(list, facts));
      else {
        const picked = await pickSkills(list, facts, agents, questions, say);
        if (picked === null) return null;
        chosen.skills.push(...picked);
      }
    }
    return chosen;
  } finally {
    // While the terminal is read, Ctrl-C is not a signal.
    questions?.close();
  }
}

function productLine(state: Facts["products"][number]): string {
  if (state.kind === "installed") return texts.alreadyInstalled(state.id, state.version);
  if (state.kind === "outdated") return texts.newerProduct(state.id, state.version, state.latest);
  return state.kind === "elsewhere" ? texts.fromElsewhere(state.id, state.path) : "";
}

function unreadable(list: SkillList, facts: Facts): string {
  if (list.kind !== "core-too-old") return texts.SKILLS_UNREADABLE;
  const manager = facts.manager.usable ? facts.manager.name : "npm";
  return texts.coreTooOldForSkills(manager, facts.system.platform);
}

async function pickSkills(
  list: SkillsRead,
  facts: Facts,
  agents: readonly AgentId[],
  questions: ReturnType<SetupDeps["openQuestions"]>,
  say: (text: string) => void,
): Promise<readonly Skill[] | null> {
  const offered = list.skills.filter((skill) => !skill.held && skill.agents.some((id) => agents.includes(id)));
  if (offered.length === 0) {
    say(agents.length === 1 && agents[0] === "codex" ? texts.NO_SKILLS_FOR_CODEX : texts.NO_SKILLS_YET);
    return [];
  }
  const lines = offered.map((skill) => {
    const used = skill.agents.filter((id) => agents.includes(id));
    return {
      name: skill.name,
      text: skill.text,
      needs: skill.needs,
      installed: used.every((id) => facts.states[id]?.plugins.includes(skill.name) === true),
      only: agents.length === 2 && used.length === 1 ? (used[0] as AgentId) : null,
      notes: used.flatMap((id) => skill.notes[id] ?? []),
    };
  });
  const picked = await questions.pick(texts.skillList(lines), lines);
  return picked === null ? null : offered.filter((skill) => picked.includes(skill.name));
}

function dryRun(facts: Facts, plan: Plan, deps: SetupDeps): string {
  const manager = facts.manager.usable && facts.manager.name === "bun" ? "bun" : texts.npmCommand(facts.system.platform);
  const npm = texts.npmCommand(facts.system.platform);
  const commands = plan.steps.map((step) =>
    step.kind === "agent"
      ? deps.agents.command(step.agent, step.action)
      : `${step.kind === "bun" ? npm : manager} ${step.args.join(" ")}`,
  );
  const right = plan.right.map((state) =>
    state.kind === "elsewhere" ? `Opum ${texts.PRODUCT_NAMES[state.id]} at ${state.path}` : `Opum ${texts.PRODUCT_NAMES[state.id]}${"version" in state ? ` ${state.version}` : ""}`,
  );
  return texts.dryRun(commands, right);
}

/** A lookup for another tool's command, under the rules of `opum add`. Null when none is usable. */
function exactVersion(installer: InstallerDeps, tool: OtherTool, id: ProductId): string | null {
  const info = installer.versionInfo(tool === "pnpm" ? "pnpm" : "npm", packageName(id), undefined, 10_000);
  return info === null || info.deprecated || isBelowInstallFloor(info.version) ? null : info.version;
}

/** Core belongs to another tool: name its command, always at exact versions. */
function otherTool(
  tool: OtherTool,
  facts: Facts,
  chosen: Selection,
  deps: SetupDeps,
  complain: (text: string) => void,
  say: (text: string) => void,
): void {
  const wanted = chosen.products.filter((id) => facts.products.some((state) => state.id === id && state.kind === "missing"));
  const bunless = chosen.bunless && !bunSuffices(facts.bunVersion);
  const found = new Map<ProductId, string>();
  for (const id of bunless ? [...wanted, "tracker" as const] : wanted) {
    const version = exactVersion(deps.installer, tool, id);
    if (version === null) break; // One unread answer: don't wait for more.
    found.set(id, version);
  }
  const pair = wanted.filter((id) => id !== "tracker" && found.has(id));
  const versions = pair.map((id) => found.get(id) as string);
  if (new Set(versions).size > 1) {
    complain(outOfStep(pair.map((id) => KNOWN_MODULES.find((module) => module.id === id) as (typeof KNOWN_MODULES)[number]), versions));
    for (const id of pair) found.delete(id);
  }
  const command = installCommandName(tool);
  const spec = (id: ProductId): string => `${packageName(id)}@${found.get(id)}`;
  const specs = wanted.filter((id) => found.has(id)).map(spec);
  if (specs.length > 0) say(texts.otherTool(tool, command, specs));
  for (const id of wanted) {
    const name = `Opum ${texts.PRODUCT_NAMES[id]}`;
    chosen.missing.push(
      found.has(id)
        ? texts.notInstalled(name, texts.cantInstallWith(tool), `${command} ${spec(id)}`)
        : texts.notInstalled(name, texts.versionRefused, "opum setup"),
    );
  }
  if (bunless && found.has("tracker")) say(texts.bunLeftOut(facts.system.platform, `${command} ${spec("tracker")}`));
}

function lastScreen(
  options: SetupOptions,
  facts: Facts,
  agents: readonly AgentId[],
  chosen: Selection,
  done: readonly string[],
  outcomes: ReadonlyMap<AgentId, readonly string[]>,
  list: SkillList | null,
): string {
  const failed = chosen.missing.length > 0;
  const skillNames = chosen.skills.map((skill) => skill.name);
  const skills = agents.flatMap((id) => {
    const got = (outcomes.get(id) ?? []).filter((name) => skillNames.includes(name));
    if (got.length === 0) return [];
    return [failed ? texts.skillCount(got.length, id) : texts.skillsIn(got, id)];
  });
  const items = [...done.filter((name) => name !== "Bun"), ...done.filter((name) => name === "Bun"), ...skills];
  const plugged = agents.filter((id) => outcomes.has(id));
  const changed = items.length > 0 || plugged.length > 0;
  let text = "";
  if (failed) text += texts.INCOMPLETE + (items.length > 0 ? texts.installedSoFar(items) : "") + texts.NOT_INSTALLED + chosen.missing.join("");
  else if (!changed) text += texts.NOTHING_TO_CHANGE;
  else {
    text += texts.DONE + (items.length > 0 ? texts.installed(items) : "");
    const paned = chosen.products.filter((id) => PRODUCT_PLUGINS[id] !== undefined);
    if (plugged.includes("codex") && paned.length > 0) text += texts.codexPanes(paned);
  }
  if (plugged.length > 0) text += texts.restart(plugged);
  if (facts.agents.length === 0 && options.agents?.length !== 0) text += texts.NO_AGENT;
  if (list?.kind === "read" && list.withoutDetails.length > 0) text += texts.withoutDetails(list.withoutDetails);
  if (facts.newerCore !== null && facts.manager.usable)
    text += texts.newerCore(facts.newerCore, facts.coreVersion, facts.manager.name, facts.system.platform);
  if (facts.earlier.length > 0) text += texts.earlierCommands(facts.earlier, facts.system.platform);
  if (facts.pathFolder !== null) text += texts.notOnPath(facts.pathFolder, facts.system.platform);
  text += texts.OTHER_AGENTS;
  if (changed) text += texts.next(chosen.products);
  return text;
}

/** Made at first use, so that a run without agents never builds them. */
function agentParts(packageRoot: string): Pick<SetupDeps, "agents" | "readSkills"> {
  let agents: SetupDeps["agents"] | undefined;
  const made = (): SetupDeps["agents"] => (agents ??= createAgents({ packageRoot }));
  return {
    agents: {
      find: () => made().find(),
      state: (agent) => made().state(agent),
      command: (agent, action) => made().command(agent, action),
      run: (agent, action, slow) => made().run(agent, action, slow),
    },
    readSkills: () => createSkillReader({ packageRoot })(),
  };
}

/** The real parts. `packageRoot` is Core's own folder, the one with `dist/`. */
export function realSetupDeps(packageRoot: string, lookup: Partial<ManagerEnv> = {}): SetupDeps {
  const env: ManagerEnv = { packageRoot, platform: process.platform, ...lookup };
  const failed = (error: string): AsyncStartResult => ({ outcome: "failed", status: null, stdout: "", stderr: "", error, tries: 1 });
  return {
    probe: realProbe(env),
    installer: realInstallerDeps({ packageRoot }),
    ...agentParts(packageRoot),
    openQuestions: () => openQuestions(process.stdin, process.stdout),
    prepareInstall: (manager, args) => {
      const file = managerExecutable(manager, env);
      if (file === null) return async () => failed(`'${manager}' is not on PATH`);
      try {
        const planned = planLaunch(file, args, env);
        const windowsVerbatimArguments = planned.windowsVerbatimArguments ?? false;
        // Core's own folder, so that a project's .npmrc can't redirect it.
        return () => startProgramAsync(planned.file, planned.argv, { cwd: packageRoot, timeoutMs: INSTALL_MS, windowsVerbatimArguments }, env);
      } catch (error) {
        if (!(error instanceof LaunchRefusedError)) throw error;
        const { message } = error;
        return async () => failed(message);
      }
    },
  };
}
