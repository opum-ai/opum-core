/**
 * `opum setup` (plan section 2): check, ask, plan, install, say what happened.
 * The terminal is read by questions.ts and the agents are driven by agents.ts
 * and skills.ts; this file puts them together and prints.
 */
import {
  installCommandName,
  isBelowInstallFloor,
  limitedLookups,
  NPM_INSTALL_LIMITS,
  outOfStep,
  planAdd,
  realInstallerDeps,
  type InstallerDeps,
} from "../installer/install.js";
import { isNewerVersion } from "../installer/install.js";
import { foreignCommand, foreignCommandText, npmRootUnknown, packageCommands } from "../installer/commands-answer.js";
import { opumCmdInManagerFolder, watchOpum } from "../installer/powershell.js";
import { KNOWN_MODULES } from "../modules/known-modules.js";
import { installEnv, managerExecutable, type ManagerEnv } from "../installer/package-manager.js";
import { exitCodes } from "../contract/exit-codes.js";
import { LaunchRefusedError, planLaunch } from "../launcher/presence.js";
import { startProgramAsync, type AsyncStartResult } from "../launcher/start-program.js";
import { createAgents } from "./agents.js";
import { bunSuffices, packageName, PRODUCT_ORDER, realProbe, runChecks } from "./checks.js";
import { parseOptions } from "./options.js";
import { forced, makePlan, PRODUCT_PLUGINS } from "./plan.js";
import { openQuestions } from "./questions.js";
import { createSkillReader } from "./skills.js";
import * as texts from "./texts.js";
import type {
  AgentId,
  Facts,
  OtherTool,
  PickItem,
  Plan,
  ProductId,
  Questions,
  SetupDeps,
  SetupIo,
  SetupOptions,
  Skill,
  SkillList,
  Step,
  Stopped,
} from "./types.js";

/** Ctrl-C (plan 2.13). */
export const STOPPED = 130;
/** The limit agents.ts gives one try of a plugin. */
const PLUGIN_MINUTES = 3;

type AgentStep = Extract<Step, { kind: "agent" }>;
type SkillsRead = Extract<SkillList, { kind: "read" }>;
type List = Exclude<SkillList, Stopped>;
/** A stop among the agents, and what was under way; nothing was, between two steps. */
type Halt = { readonly underWay: string | null };

/** What the marketplace steps leave for the last screen. */
interface Marketplaces {
  /** The agent also updated plugins that were there before. */
  readonly updated: Set<AgentId>;
  /** Plugins came from a copy that may be old. */
  readonly stale: Set<AgentId>;
  readonly elsewhere: Set<AgentId>;
  /** The list of marketplaces couldn't be read, and something was chosen for the agent. */
  readonly unread: Set<AgentId>;
  /** The agent is too old for the marketplace: what to say instead of `marketplacesUnread`. */
  readonly tooOld: Map<AgentId, string>;
  /** Something chosen for the agent isn't there and has no line under `Not installed`. */
  readonly unmet: Set<AgentId>;
}

const ignore = (): void => {};
/** The terminal may be closed at any moment, and a write to a gone one must not end setup. */
function outlastTerminal(): void {
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream.listeners("error").includes(ignore)) stream.on("error", ignore);
  }
}

/**
 * Between two programs nothing else listens: a stop there must not leave the
 * next one to start. Returns whether one came, after a turn of the event loop.
 */
function stopWatch(): { readonly stopped: () => Promise<boolean>; readonly end: () => void } {
  const signals = ["SIGINT", "SIGTERM", "SIGQUIT", "SIGHUP"] as const;
  let seen = false;
  const note = (): void => void (seen = true);
  for (const signal of signals) process.on(signal, note);
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    stopped: async () => {
      await turn();
      await turn();
      return seen;
    },
    end: () => signals.forEach((signal) => process.off(signal, note)),
  };
}

interface Selection {
  readonly products: ProductId[];
  readonly skills: Skill[];
  installBun: boolean;
  /** Tracker was left out for want of Bun, and another tool's command is still to be named. */
  bunless: boolean;
  /** Lines under `Not installed`. */
  readonly missing: string[];
  /** Whether the person said yes to a product or Bun, or picked a skill. */
  agreed: boolean;
}

export async function runSetup(argv: readonly string[], io: SetupIo, deps: SetupDeps): Promise<number> {
  outlastTerminal();
  const platform = deps.probe.system().platform;
  // OCORE-93: the PowerShell line ends the run when it printed an `opum` command and
  // the installed `opum` is a .cmd file. `watchOpum` is the ONE watcher, shared with
  // the update of the command; its `end()` runs on every way out, Ctrl-C included.
  const watched = watchOpum(io, platform, () => {
    // The real probe's `where` is findExecutable("opum", ...): a path that ends in .cmd.
    const found = deps.probe.where("opum");
    return found === null ? opumCmdInManagerFolder(deps.installer, platform) : /\.cmd$/i.test(found);
  });
  try {
    return await run(argv, watched, deps);
  } finally {
    watched.end();
  }
}

async function run(argv: readonly string[], io: SetupIo, deps: SetupDeps): Promise<number> {
  const say = (text: string): void => void io.stdout.write(texts.wrap(text));
  const complain = (text: string, code: number): number => {
    io.stderr.write(texts.wrap(text));
    return code;
  };
  const parsed = parseOptions(argv);
  if (!parsed.ok) return complain(parsed.message, exitCodes.usage);
  const { options } = parsed;
  if (options.help) {
    say(texts.HELP);
    return exitCodes.success;
  }
  if (options.yes || io.terminal || options.dryRun) {
    // From the first lookup on, a Ctrl-C ends setup with its own words.
    const watch = stopWatch();
    try {
      return await checkAndInstall(options, io, deps, watch.stopped);
    } finally {
      watch.end();
    }
  }
  return complain(texts.NO_TERMINAL, exitCodes.usage);
}

async function checkAndInstall(
  options: SetupOptions,
  io: SetupIo,
  setupDeps: SetupDeps,
  stopped: () => Promise<boolean>,
): Promise<number> {
  const say = (text: string): void => void io.stdout.write(texts.wrap(text));
  const complain = (text: string, code: number): number => {
    io.stderr.write(texts.wrap(text));
    return code;
  };
  const ask = !options.yes && io.terminal;
  // The same limit on version lookups as `opum update` has. The checks ask only for
  // remarks, so what they can't read never stands in the way of an install.
  const lookups = limitedLookups(setupDeps.installer);
  const deps: SetupDeps = { ...setupDeps, installer: lookups.deps };
  const remarks: SetupDeps = { ...setupDeps, installer: limitedLookups(setupDeps.installer).deps };

  /** A stop before anything was chosen or installed. */
  const stoppedEarly = (): number => {
    say(texts.stoppedAtQuestion(deps.probe.coreVersion()));
    return STOPPED;
  };
  say(options.dryRun ? texts.DRY_RUN_TITLE : texts.TITLE);
  say(texts.CHECKING);
  const checked = await runChecks(remarks, { agents: options.agents?.length !== 0 });
  // A stop during a lookup leaves it unanswered: that is no missing Git and no broken npm.
  if (await stopped()) return stoppedEarly();
  if (!checked.ok) return "message" in checked ? complain(checked.message, exitCodes.validationOrDrift) : stoppedEarly();
  const { facts } = checked;
  const absent = options.agents?.find((id) => !facts.agents.some((agent) => agent.id === id));
  if (absent !== undefined) return complain(texts.agentNotFound(absent), exitCodes.usage);
  const agents = facts.agents.map((agent) => agent.id).filter((id) => options.agents?.includes(id) ?? true);

  // The list is read only when something may be chosen from it, or to report a named skill.
  const wanted = Array.isArray(options.skills) ? options.skills.length > 0 : agents.length > 0 && (options.skills === "all" || ask);
  // Without the list the products still install.
  const list = wanted ? await (async () => deps.readSkills())().catch((): SkillList => ({ kind: "unreadable" })) : null;
  if (list?.kind === "stopped" || (await stopped())) return stoppedEarly();
  const refusal = wrongSkill(options, list, agents);
  if (refusal !== null) return complain(refusal, exitCodes.usage);

  const questions = ask ? deps.openQuestions() : null;
  if (!options.dryRun) {
    say(header(facts, options.agents?.length !== 0));
    // Rule 1 (OCORE-95): right after the header, the line that says what setup
    // will change in the agents that were neither chosen nor left out.
    const changed = changeableAgents(facts, agents, options, list);
    if (changed.length > 0) {
      say(texts.agentsLine(changed, agents));
      say("\n");
    }
  }
  const chosen = await choose(options, facts, agents, list, deps, say, questions);
  if (chosen === null) return stoppedEarly();

  // After one unread answer no further product is planned, once its message has been said.
  let told = false;
  const find = (id: ProductId): ReturnType<typeof planAdd> => {
    if (told) return { ok: false, exitCode: 1 };
    const planned = planAdd(id, io, deps.installer);
    told = !planned.ok && lookups.dead();
    return planned;
  };
  let plan = makePlan(facts, { ...chosen, agents }, find);
  if (plan.outOfStep.length > 0) {
    const members = plan.outOfStep.map(({ id }) => KNOWN_MODULES.find((module) => module.id === id) as (typeof KNOWN_MODULES)[number]);
    io.stderr.write(texts.wrap(outOfStep(members, plan.outOfStep.map(({ version }) => version))));
  }
  for (const id of plan.refused) chosen.missing.push(texts.notInstalled(`Opum ${texts.PRODUCT_NAMES[id]}`, texts.versionRefused, `opum add ${id}`));
  if (!facts.manager.usable) otherTool(facts.manager.name, facts, chosen, deps, (text) => void io.stderr.write(texts.wrap(text)), say);
  if (await stopped()) return stoppedEarly();
  // OCORE-99: before any change, including a dry run and --yes, every npm install
  // step of the final plan checks the command paths it would write.
  const npmRoot = deps.installer.globalRoot("npm");
  const setupManager = facts.manager.usable ? facts.manager.name : null;
  for (const step of plan.steps) {
    if (step.kind === "agent") continue;
    const tool = step.kind === "bun" ? "npm" : setupManager;
    if (tool !== "npm") continue;
    if (npmRoot === null) {
      io.stderr.write(npmRootUnknown);
      return exitCodes.validationOrDrift;
    }
    const name = step.kind === "bun" ? "bun" : packageName(step.id);
    const foreign = foreignCommand(npmRoot, facts.system.platform, name, packageCommands(npmRoot, name));
    if (foreign !== null) {
      io.stderr.write(foreignCommandText(foreign));
      return exitCodes.validationOrDrift;
    }
  }
  if (options.dryRun) {
    say(dryRun(facts, plan, deps));
    if (chosen.missing.length > 0) say(texts.NOT_INSTALLED + chosen.missing.join(""));
    for (const id of agents) {
      const state = facts.states[id];
      const unmet = wantedPlugins(chosen, id).some((name) => !state?.plugins.includes(name));
      if (state?.marketplace === "unreadable" && unmet) say(texts.marketplacesUnread(id));
      if (state?.marketplace === "elsewhere") say(texts.pointsElsewhere(id, unmet));
    }
    return plan.refused.length === 0 ? exitCodes.success : exitCodes.validationOrDrift;
  }

  // OCORE-95, OCORE-99: before the first change, the Bun `--force` repairs are
  // said, and one Continue question asks for every repair and for anything
  // else no earlier question covered.
  const broken = new Set(facts.products.filter((product) => product.kind === "broken").map((product) => product.id));
  const repairSteps = plan.steps.filter(
    (step): step is Extract<Step, { kind: "product" }> => step.kind === "product" && broken.has(step.id),
  );
  const forcedSteps = repairSteps.filter((step) => step.args.includes("--force"));
  if (forcedSteps.length > 0) say(texts.BUN_FORCE);
  if (questions !== null) {
    if (repairSteps.length > 0 || (!chosen.agreed && planChanges(facts, plan))) {
      for (const step of repairSteps) say(texts.repair(`Opum ${texts.PRODUCT_NAMES[step.id]}`));
      const answer = await questions.confirm(texts.CONTINUE);
      // Ctrl-C right after the answer is close()'s to report; either way nothing starts.
      const late = questions.close() === "stopped";
      if (answer === null || late) return stoppedEarly();
      if (!answer) {
        if (repairSteps.length > 0) {
          const tool = facts.manager.usable ? facts.manager.name : "npm";
          for (const step of repairSteps) {
            const command = `${tool === "bun" ? "bun" : texts.npmCommand(facts.system.platform)} ${step.args.join(" ")}`;
            chosen.missing.push(
              texts.notInstalled(
                `Opum ${texts.PRODUCT_NAMES[step.id]}`,
                tool === "bun" ? texts.bunRepairLeftOut : texts.repairLeftOut,
                command,
              ),
            );
          }
          if (chosen.agreed) {
            const dropped = new Set<Step>(repairSteps);
            // Bun is only there for Tracker.
            if (repairSteps.some((step) => step.id === "tracker")) for (const step of plan.steps) if (step.kind === "bun") dropped.add(step);
            // The plugin of a left-out product isn't installed either, as after
            // a failed install; an agent's marketplace step goes too when no
            // plugin step of that agent is left.
            const names = new Set(repairSteps.flatMap((step) => (PRODUCT_PLUGINS[step.id] === undefined ? [] : [PRODUCT_PLUGINS[step.id] as string])));
            for (const step of plan.steps)
              if (step.kind === "agent" && step.action.kind === "plugin" && names.has(step.action.name)) dropped.add(step);
            for (const step of plan.steps)
              if (
                step.kind === "agent" &&
                step.action.kind === "marketplace" &&
                !plan.steps.some((later) => later.kind === "agent" && later.agent === step.agent && later.action.kind === "plugin" && !dropped.has(later))
              )
                dropped.add(step);
            plan = { ...plan, steps: plan.steps.filter((step) => !dropped.has(step)) };
            if (plan.steps.length === 0) {
              if (chosen.missing.length > 0) say(texts.NOT_INSTALLED + chosen.missing.join(""));
              say(texts.NOTHING_CHANGED);
              return exitCodes.success;
            }
          } else {
            if (chosen.missing.length > 0) say(texts.NOT_INSTALLED + chosen.missing.join(""));
            say(texts.NOTHING_CHANGED);
            return exitCodes.success;
          }
        } else {
          if (chosen.missing.length > 0) say(texts.NOT_INSTALLED + chosen.missing.join(""));
          say(texts.NOTHING_CHANGED);
          return exitCodes.success;
        }
      }
    }
  }

  const installed = await installProducts(facts, plan, chosen, deps, io, ask, stopped);
  if (installed === null) return STOPPED;
  const { done, without, olderBun } = installed;
  const agentRun = await installPlugins(facts, plan, agents, without, chosen, list, deps, say, stopped);
  if (agentRun.stopped !== null) {
    say(texts.stoppedWhileInstalling([`Opum Core ${facts.coreVersion}`, ...done], agentRun.stopped.underWay));
    return STOPPED;
  }
  say(showBunRepairWarnings(lastScreen(options, facts, agents, chosen, done, olderBun, agentRun.outcomes, agentRun.marketplaces, list)));
  const all = chosen.missing.length === 0 && agentRun.marketplaces.unmet.size === 0 && olderBun === null;
  return all ? exitCodes.success : exitCodes.validationOrDrift;
}

/** A repair message that needs the Bun `--force` warning before it on its screen. */
const BUN_REPAIR_MARK = "\u0000opum-bun-repair\u0000";
const markBunRepair = (text: string, forcedRepair: boolean): string => (forcedRepair ? BUN_REPAIR_MARK + text : text);
/** Once per screen, before the first Bun repair command. */
function showBunRepairWarnings(text: string): string {
  let shown = false;
  return text.replaceAll(BUN_REPAIR_MARK, () => {
    if (shown) return "";
    shown = true;
    return texts.BUN_FORCE;
  });
}

/**
 * The products and Bun, one after another. An install is never ended by force
 * on our own: the first Ctrl-C waits for it, the second ends it. Null when
 * stopped, with the last words already said.
 */
async function installProducts(
  facts: Facts,
  plan: Plan,
  chosen: Selection,
  deps: SetupDeps,
  io: SetupIo,
  ask: boolean,
  stopped: () => Promise<boolean>,
): Promise<{ readonly done: string[]; readonly without: ReadonlySet<string>; readonly olderBun: string | null } | null> {
  const say = (text: string): void => void io.stdout.write(texts.wrap(text));
  const manager = facts.manager.usable ? facts.manager.name : null;
  const npm = texts.npmCommand(facts.system.platform);
  // Planned before anything runs: the npm question blocks.
  const installs = plan.steps.flatMap((step) => {
    if (step.kind === "agent" || manager === null) return [];
    const tool = step.kind === "bun" ? "npm" : manager;
    const start = deps.prepareInstall(tool, step.args, {
      onFirstPress: () => say(`\n${texts.waitingFor(tool, facts.system.platform)}`),
      onStillWorking: () => say(texts.STILL_DOWNLOADING),
    });
    const repair = `${tool === "npm" ? npm : tool} ${(tool === "bun" && !step.args.includes("--force") ? forced(step.args) : step.args).join(" ")}`;
    return [{ step, tool, start, repair, forcedRepair: repair.split(" ").includes("--force") }];
  });
  if (ask && plan.steps.length > 0) say("\n");

  const done: string[] = [];
  /** Plugins of products that did not install. */
  const without = new Set<string>();
  let bunMissing = false;
  /** What to say where the Bun just installed is not the one PATH finds. */
  let olderBun: string | null = null;
  const sofar = (): string[] => [`Opum Core ${facts.coreVersion}`, ...done];
  for (const { step, tool, start, repair, forcedRepair } of installs) {
    const name = step.kind === "bun" ? "Bun" : `Opum ${texts.PRODUCT_NAMES[step.id]}`;
    const short = step.kind === "bun" ? "Bun" : texts.PRODUCT_NAMES[step.id];
    const command = step.kind === "bun" ? repair : `opum add ${step.id}`;
    if (step.kind === "product" && step.id === "tracker" && bunMissing) {
      chosen.missing.push(texts.notInstalled(name, texts.needsBun, command));
      continue;
    }
    if (await stopped()) {
      say(texts.stoppedWhileInstalling(sofar(), null));
      return null;
    }
    say(texts.installing(name));
    const result = await start();
    if (result.outcome === "stopped") {
      // However it ended: a second Ctrl-C can reach npm itself, so look what is there.
      const there = whatIsThere(deps, facts, step, tool);
      if (there === "broken") say(`\n${showBunRepairWarnings(markBunRepair(texts.stoppedBroken(sofar(), name, repair), forcedRepair))}`);
      else {
        if (there === "installed") done.push(short);
        say(`\n${texts.stoppedWhileInstalling(sofar(), there === "not-installed" ? name : null)}`);
      }
      return null;
    }
    // npm and Bun can say they worked and leave another version, none, or a
    // command that doesn't answer (OCORE-95): none of that is ever "Installed".
    if (step.kind === "product" && result.outcome === "done") {
      const root = deps.installer.globalRoot(tool);
      const whole = root === null ? null : deps.probe.wholeVersion(tool, root, packageName(step.id));
      if (whole === null || whole !== step.version) {
        say("\n");
        chosen.missing.push(
          markBunRepair(
            whole === null ? texts.mayNotStart(name, repair) : texts.stillAt(name, whole, step.version, repair),
            forcedRepair,
          ),
        );
        without.add(PRODUCT_PLUGINS[step.id] ?? "");
      } else {
        say(`${step.version}\n`);
        done.push(short);
      }
    } else if (result.outcome === "done") {
      say(texts.DONE_STEP);
      done.push(short);
      if (step.kind === "bun") olderBun = olderBunThan(deps);
    } else {
      say("\n");
      io.stderr.write(`${result.stdout}${result.stderr}${result.error === undefined ? "" : `${result.error}\n`}`);
      chosen.missing.push(texts.notInstalled(name, texts.managerFailed(step.kind === "bun" ? "npm" : (manager as "npm" | "bun")), command));
      bunMissing ||= step.kind === "bun";
      if (step.kind === "product") without.add(PRODUCT_PLUGINS[step.id] ?? "");
    }
  }
  // A stop after the last install still starts no plugin.
  if (await stopped()) {
    say(texts.stoppedWhileInstalling(sofar(), null));
    return null;
  }
  // Said only where Tracker did get installed.
  return { done, without, olderBun: done.includes(texts.PRODUCT_NAMES.tracker) ? olderBun : null };
}

/** After Bun was installed: the remark for an older Bun that PATH still finds first, or null. */
function olderBunThan(deps: SetupDeps): string | null {
  const found = deps.probe.version("bun");
  if (found === null || bunSuffices(found)) return null;
  return texts.olderBunFirst(deps.installer.installedVersion("npm", "bun") ?? "", found, deps.probe.where("bun") ?? "");
}

/**
 * After a stop: is the product in, still usable without it, left incomplete, or,
 * as after a first install that was rolled back, not there at all?
 */
function whatIsThere(
  deps: SetupDeps,
  facts: Facts,
  step: Exclude<Step, AgentStep>,
  tool: "npm" | "bun",
): "installed" | "not-installed" | "broken" | "nothing" {
  const root = deps.installer.globalRoot(tool);
  const name = step.kind === "bun" ? "bun" : packageName(step.id);
  const absent = root !== null && !deps.probe.present(root, name);
  // A Bun that starts is not broken, wherever it came from.
  if (step.kind === "bun") {
    if (deps.probe.version("bun") !== null) return "not-installed";
    return facts.bunVersion === null && absent ? "nothing" : "broken";
  }
  const version = root === null ? null : deps.probe.wholeVersion(tool, root, name);
  if (version !== null) return version === step.version ? "installed" : "not-installed";
  const before = facts.products.find((product) => product.id === step.id)?.kind;
  return before === "missing" && absent ? "nothing" : "broken";
}

/** The plugins the choices call for in one agent. */
function wantedPlugins(chosen: Selection, agent: AgentId, without: ReadonlySet<string> = new Set()): string[] {
  return [
    ...chosen.products.flatMap((product) => PRODUCT_PLUGINS[product] ?? []).filter((name) => !without.has(name)),
    ...chosen.skills.filter((skill) => skill.agents.includes(agent)).map((skill) => skill.name),
  ];
}

/** Rule 1 (OCORE-95): is the product named, or may it still be chosen? A product that is there but not named with --products gets no plugin. */
function thereOrChosen(options: SetupOptions, facts: Facts, id: ProductId): boolean {
  return facts.products.some((product) => product.id === id) && (options.products === null || options.products.includes(id));
}

/**
 * Rule 1 (OCORE-95): the agents setup will change something in, without being
 * asked. An agent whose marketplace can't be read or points elsewhere is not
 * among them: setup changes nothing there.
 */
function changeableAgents(facts: Facts, agents: readonly AgentId[], options: SetupOptions, list: List | null): readonly AgentId[] {
  if (options.agents !== null || agents.length === 0) return [];
  const wanted = new Set(PRODUCT_ORDER.filter((id) => thereOrChosen(options, facts, id)).flatMap((id) => PRODUCT_PLUGINS[id] ?? []));
  const named = options.skills;
  const skills = list?.kind === "read" && named !== null ? list.skills.filter((skill) => !skill.held && (named === "all" || named.includes(skill.name))) : [];
  return agents.filter((id) => {
    const state = facts.states[id] ?? null;
    if (state?.marketplace === "elsewhere" || state?.marketplace === "unreadable") return false;
    // A plugin of a wanted product, or a skill named with --skills, is missing.
    const names = [...wanted, ...skills.filter((skill) => skill.agents.includes(id)).map((skill) => skill.name)];
    return names.some((name) => !state?.plugins.includes(name));
  });
}

/** Rule 2 (OCORE-95): what the one Continue question is asked for. */
function planChanges(facts: Facts, plan: Plan): boolean {
  return plan.steps.some((step) => {
    if (step.kind === "agent") {
      if (step.action.kind === "plugin") return true;
      // A marketplace that is there would only be refreshed, and today's run
      // refreshes it only when a plugin of the agent is to be installed.
      if (facts.states[step.agent]?.marketplace === "added")
        return plan.steps.some((later) => later.kind === "agent" && later.agent === step.agent && later.action.kind === "plugin");
      return true;
    }
    if (step.kind === "product")
      return facts.products.some((state) => state.id === step.id && state.kind === "broken");
    return false;
  });
}

/** The agents side by side; within one, one step after another. */
async function installPlugins(
  facts: Facts,
  plan: Plan,
  agents: readonly AgentId[],
  without: ReadonlySet<string>,
  chosen: Selection,
  list: List | null,
  deps: SetupDeps,
  say: (text: string) => void,
  signalled: () => Promise<boolean>,
): Promise<{ readonly stopped: Halt | null; readonly outcomes: ReadonlyMap<AgentId, readonly string[]>; readonly marketplaces: Marketplaces }> {
  const outcomes = new Map<AgentId, string[]>();
  const marketplaces: Marketplaces = { updated: new Set(), stale: new Set(), elsewhere: new Set(), unread: new Set(), tooOld: new Map(), unmet: new Set() };
  let stopped: Halt | null = null;
  let asked = list === null ? undefined : Promise.resolve<SkillList>(list);
  /** Why an agent failed, when it is older than the marketplace asks for. The list is read now if it wasn't. */
  const tooOld = async (id: AgentId, have: string | null): Promise<string | null> => {
    const read = await (asked ??= (async () => deps.readSkills())().catch((): SkillList => ({ kind: "unreadable" })));
    const needs = read.kind === "read" ? read.oldest?.[id] : undefined;
    return needs !== undefined && have !== null && isNewerVersion(needs, have) ? texts.agentTooOld(id, needs, have) : null;
  };
  await Promise.all(
    agents.map(async (id) => {
      const agent = facts.agents.find((found) => found.id === id) as Facts["agents"][number];
      const steps = plan.steps.filter(
        (step): step is AgentStep =>
          step.kind === "agent" && step.agent === id && !(step.action.kind === "plugin" && without.has(step.action.name)),
      );
      // With every plugin of this agent left out there is nothing to refresh for.
      if (!steps.some((step) => step.action.kind === "plugin")) return;
      /** The refresh or the add didn't work; a plugin may still install from an old copy. */
      let unrefreshed = false;
      /** The command that adds the marketplace, where that failed: it comes before the others. */
      let addFirst = "";
      /** Without a command: it would install from the other source. */
      const pointsAway = (plugins: readonly AgentStep[]): void => {
        marketplaces.elsewhere.add(id);
        marketplaces.unmet.add(id);
        for (const { action } of plugins)
          if (action.kind === "plugin") chosen.missing.push(texts.notInstalled(texts.pluginIn(action.name, id), texts.marketplaceElsewhere));
      };
      for (const [at, { action }] of steps.entries()) {
        const label = action.kind === "plugin" ? action.name : "marketplace";
        if (await signalled()) stopped ??= { underWay: null };
        if (stopped !== null) return;
        const refresh = action.kind === "marketplace" && facts.states[id]?.marketplace === "added";
        const again = deps.agents.command(id, action);
        if (refresh) say(texts.refreshing(id));
        const result = await deps.agents.run(agent, action, () => say(`${texts.agentStep(id, label)}${texts.STILL_DOWNLOADING.trim()}\n`));
        if (result.kind === "stopped") {
          stopped = { underWay: texts.pluginIn(label, id) };
          return;
        }
        // Said once for the agent, and nothing more is tried in it.
        if (result.kind === "unreadable") {
          marketplaces.unread.add(id);
          marketplaces.unmet.add(id);
          return;
        }
        if (result.kind === "elsewhere") return pointsAway(steps.slice(at));
        if (action.kind === "marketplace") {
          if (result.kind === "done" && result.alsoUpdated) marketplaces.updated.add(id);
          if (result.kind === "no-marketplace") {
            // The add didn't take and the list still shows no marketplace of
            // ours: no plugin is asked for, and each is not installed, with
            // the add command first (OCORE-95). An agent older than the
            // marketplace asks for is named by its version, as for a plugin.
            const old = result.timedOut ? null : await tooOld(id, agent.version);
            // `tooOld` can read the list of skills, which takes seconds: a
            // stop in that time is not lost, even when this was the last step.
            if (!result.timedOut && (await signalled())) {
              stopped ??= { underWay: null };
              return;
            }
            const why = old ?? (result.timedOut ? texts.noAnswer(PLUGIN_MINUTES, result.tries) : texts.agentFailed(id, result.tries));
            const add = `${again}\n    `;
            for (const later of steps.slice(at + 1))
              if (later.action.kind === "plugin")
                chosen.missing.push(
                  texts.notInstalled(texts.pluginIn(later.action.name, id), why, `${add}${deps.agents.command(id, later.action)}`),
                );
            return;
          }
          unrefreshed = result.kind === "failed" || result.kind === "timed-out";
          if (unrefreshed && !refresh) addFirst = `${again}\n    `;
          continue;
        }
        if (result.kind === "done") {
          say(`${texts.agentStep(id, label)}${texts.DONE_STEP}`);
          outcomes.set(id, [...(outcomes.get(id) ?? []), action.name]);
          if (unrefreshed) marketplaces.stale.add(id);
          continue;
        }
        const old = result.kind === "failed" ? await tooOld(id, agent.version) : null;
        // `tooOld` can read the list of skills, which takes seconds: a stop in
        // that time is not lost, even when this was the last step.
        if (result.kind === "failed" && (await signalled())) {
          stopped ??= { underWay: null };
          return;
        }
        const why = old ?? (result.kind === "timed-out" ? texts.noAnswer(PLUGIN_MINUTES, result.tries) : texts.agentFailed(id, result.tries));
        chosen.missing.push(texts.notInstalled(texts.pluginIn(label, id), why, `${addFirst}${again}`));
      }
    }),
  );
  // The plan has no steps for these agents.
  for (const id of stopped === null ? agents : []) {
    const state = facts.states[id] ?? null;
    if (state?.marketplace !== "elsewhere" && state?.marketplace !== "unreadable") continue;
    const absent = wantedPlugins(chosen, id, without).filter((name) => !state.plugins.includes(name));
    if (state.marketplace === "elsewhere") {
      marketplaces.elsewhere.add(id);
      for (const name of absent) chosen.missing.push(texts.notInstalled(texts.pluginIn(name, id), texts.marketplaceElsewhere));
    } else if (absent.length > 0) {
      // OCORE-95: an agent too old for the marketplace is named by its version.
      const old = await tooOld(id, facts.agents.find((found) => found.id === id)?.version ?? null);
      // `tooOld` can read the list of skills: a stop in that time is not lost.
      if (await signalled()) {
        stopped ??= { underWay: null };
        break;
      }
      marketplaces.unread.add(id);
      if (old !== null) marketplaces.tooOld.set(id, old);
    }
    if (absent.length > 0) marketplaces.unmet.add(id);
  }
  return { stopped, outcomes, marketplaces };
}

/** `--skills` names that can't be chosen end with exit 2, before anything changes. */
function wrongSkill(options: SetupOptions, list: List | null, agents: readonly AgentId[]): string | null {
  if (list?.kind !== "read" || !Array.isArray(options.skills)) return null;
  const offered = list.skills.filter((skill) => !skill.held).map((skill) => skill.name);
  for (const name of options.skills) {
    const skill = list.skills.find((candidate) => candidate.name === name);
    if (skill === undefined) return texts.unknownSkill(name, offered);
    if (skill.held) return texts.skillHeld(name);
    if (agents.length > 0 && !skill.agents.some((id) => agents.includes(id)))
      return texts.skillForOneAgent(name, skill.agents[0] as AgentId, agents[0] as AgentId);
  }
  return null;
}

function header(facts: Facts, looked: boolean): string {
  const { system, manager } = facts;
  return (
    texts.checked(system.os, system.arch, system.nodeVersion, manager.name, manager.version, facts.gitVersion) +
    // With --no-agents nothing was looked for.
    (looked ? texts.found(facts.agents) : "") +
    texts.core(facts.coreVersion)
  );
}

/**
 * The products and skills, from the options or the answers. Null when stopped.
 * `questions` was opened by the caller, which asks the Continue question later;
 * the wrapper here also records that a question was put to the person.
 */
async function choose(
  options: SetupOptions,
  facts: Facts,
  agents: readonly AgentId[],
  list: List | null,
  deps: SetupDeps,
  say: (text: string) => void,
  questions: Questions | null,
): Promise<Selection | null> {
  const chosen: Selection = { products: [], skills: [], installBun: false, bunless: false, missing: [], agreed: false };
  const ask =
    questions === null
      ? null
      : {
          confirm: (question: string): Promise<boolean | null> => questions.confirm(question),
          pick: (listText: string, items: readonly PickItem[]): Promise<readonly string[] | null> => questions.pick(listText, items),
          close: () => questions.close(),
        };
  /** A stop can come after the last answer and before close(). */
  let late = false;
  const agreed = new Set<ProductId>();
  try {
    for (const id of PRODUCT_ORDER) {
      const state = facts.products.find((product) => product.id === id) as Facts["products"][number];
      if (options.products !== null && !options.products.includes(id)) continue;
      // `--dry-run` lists what is there under "Already right".
      if (!options.dryRun) say(productLine(state));
      let wanted = true;
      if (state.kind === "missing" && options.products === null && ask !== null) {
        const answer = await ask.confirm(texts.PRODUCT_QUESTIONS[id]);
        if (answer === null) return null;
        wanted = answer;
        if (answer) agreed.add(id);
      }
      if (wanted) chosen.products.push(id);
    }

    const tracker = facts.products.find((product) => product.id === "tracker");
    const wantsTracker = tracker?.kind === "missing" || tracker?.kind === "broken";
    if (chosen.products.includes("tracker") && wantsTracker && !bunSuffices(facts.bunVersion)) {
      // Setup installs Bun only with a manager it can use.
      const noNpm = facts.manager.usable && facts.manager.name === "bun" && !deps.probe.onPath("npm");
      const bunAsked = facts.manager.usable && !noNpm ? ask : null;
      const answer = bunAsked === null ? false : await bunAsked.confirm(texts.bunQuestion(facts.bunVersion));
      if (answer === null) return null;
      chosen.installBun = answer;
      // For a broken Tracker, Continue asks about the repair itself.
      if (answer && tracker?.kind === "missing") agreed.add("tracker");
      if (!answer) {
        agreed.delete("tracker");
        chosen.products.splice(chosen.products.indexOf("tracker"), 1);
        const platform = facts.system.platform;
        // Asked for by name, it counts as missing; else it was never asked for.
        if (!facts.manager.usable) chosen.bunless = true;
        else if (noNpm) {
          if (options.products !== null) chosen.missing.push(texts.notInstalled("Opum Tracker", texts.needsBun, "opum add tracker"));
          say(texts.BUN_WITHOUT_NPM);
        } else if (options.products !== null)
          chosen.missing.push(texts.notInstalled("Opum Tracker", texts.needsBun, `${texts.npmCommand(platform)} ${texts.BUN_INSTALL_ARGS.join(" ")}\n    opum add tracker`));
        else say(bunAsked === null ? texts.bunLeftOut(platform) : texts.bunRefused(platform));
      }
    }

    if (Array.isArray(options.skills) || options.skills === "all") {
      if (list?.kind === "read") {
        const usable = list.skills.filter((skill) => !skill.held && skill.agents.some((id) => agents.includes(id)));
        const named = options.skills;
        chosen.skills.push(...(named === "all" ? usable : usable.filter((skill) => named.includes(skill.name))));
        // With no coding agent a skill that was named has nowhere to go.
        for (const skill of agents.length === 0 && named !== "all" ? list.skills.filter((one) => named.includes(one.name)) : [])
          chosen.missing.push(texts.notInstalled(skill.name, texts.noAgentForIt, `opum setup --skills ${skill.name}`));
      } else {
        // Without the list only the names given can be reported; without an agent, `all` is nothing.
        const names = Array.isArray(options.skills) ? options.skills.map(texts.cleaned) : list === null ? [] : ["all"];
        for (const name of names) chosen.missing.push(texts.notInstalled(name, texts.skillsUnread, `opum setup --skills ${name}`));
      }
      if (list !== null && list.kind !== "read") say(unreadable(list, facts));
    } else if (ask !== null && list !== null) {
      if (list.kind !== "read") say(unreadable(list, facts));
      else {
        const picked = await pickSkills(list, facts, agents, ask, say);
        if (picked === null) return null;
        chosen.skills.push(...picked);
        chosen.agreed = picked.length > 0;
      }
    }
    // A No, or a Yes that fell away with Bun, asks for nothing.
    chosen.agreed ||= agreed.size > 0;
  } finally {
    // While the terminal is read, Ctrl-C is not a signal.
    late = ask?.close() === "stopped";
  }
  return late ? null : chosen;
}

function productLine(state: Facts["products"][number]): string {
  if (state.kind === "installed") return texts.alreadyInstalled(state.id, state.version);
  if (state.kind === "outdated") return texts.newerProduct(state.id, state.version, state.latest);
  return state.kind === "elsewhere" ? texts.fromElsewhere(state.id, state.path) : "";
}

function unreadable(list: List, facts: Facts): string {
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
  const commands = plan.steps.map((step) => {
    const command =
      step.kind === "agent"
        ? deps.agents.command(step.agent, step.action)
        : `${step.kind === "bun" ? npm : manager} ${step.args.join(" ")}`;
    // Rule 3 (OCORE-95): under a Bun `--force` step the sentence stands there.
    return step.kind === "product" && step.args.includes("--force") ? `${command}\n${texts.bunForceUnderStep()}` : command;
  });
  const right = plan.right.map((state) =>
    state.kind === "elsewhere" ? `Opum ${texts.PRODUCT_NAMES[state.id]} at ${state.path}` : `Opum ${texts.PRODUCT_NAMES[state.id]}${"version" in state ? ` ${state.version}` : ""}`,
  );
  return texts.dryRun(commands, right);
}

/** A lookup for another tool's command, under the rules of `opum add`. Null when none is usable. */
function exactVersion(installer: InstallerDeps, tool: OtherTool, id: ProductId): string | null {
  const info = installer.versionInfo(tool === "pnpm" ? "pnpm" : "npm", packageName(id), undefined, 10_000);
  return info == null || info.deprecated || isBelowInstallFloor(info.version) ? null : info.version;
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
  olderBun: string | null,
  outcomes: ReadonlyMap<AgentId, readonly string[]>,
  marketplaces: Marketplaces,
  list: List | null,
): string {
  const failed = chosen.missing.length > 0 || marketplaces.unmet.size > 0;
  /** Chosen and there now: only these have panes and a next step. */
  const present = chosen.products.filter(
    (id) => done.includes(texts.PRODUCT_NAMES[id]) || facts.products.some((state) => state.id === id && state.kind !== "missing" && state.kind !== "broken"),
  );
  const skillNames = chosen.skills.map((skill) => skill.name);
  const skills = agents.flatMap((id) => {
    const got = (outcomes.get(id) ?? []).filter((name) => skillNames.includes(name));
    if (got.length === 0) return [];
    return [failed ? texts.skillCount(got.length, id) : texts.skillsIn(got, id)];
  });
  const items = [...done.filter((name) => name !== "Bun"), ...done.filter((name) => name === "Bun"), ...skills];
  const plugged = agents.filter((id) => outcomes.has(id));
  const restarted = agents.filter((id) => outcomes.has(id) || marketplaces.updated.has(id));
  const changed = items.length > 0 || restarted.length > 0;
  let text = "";
  // The remark about Bun stands right below the line that says Tracker is installed.
  const bun = olderBun ?? "";
  if (failed) text += texts.INCOMPLETE + (items.length > 0 ? texts.installedSoFar(items) : "") + bun + (chosen.missing.length > 0 ? texts.NOT_INSTALLED + chosen.missing.join("") : "");
  else if (!changed) text += texts.NOTHING_TO_CHANGE;
  else {
    text += (olderBun === null ? texts.DONE : texts.DONE_WITHOUT_TRACKER) + (items.length > 0 ? texts.installed(items) : "") + bun;
    const paned = present.filter((id) => PRODUCT_PLUGINS[id] !== undefined);
    if (plugged.includes("codex") && paned.length > 0) text += texts.codexPanes(paned);
  }
  for (const id of agents) {
    if (marketplaces.unread.has(id)) text += marketplaces.tooOld.get(id) ?? texts.marketplacesUnread(id);
    if (marketplaces.elsewhere.has(id)) text += texts.pointsElsewhere(id, marketplaces.unmet.has(id));
    if (marketplaces.stale.has(id)) text += texts.refreshFailed(id, outcomes.get(id) ?? []);
    if (marketplaces.updated.has(id)) text += texts.alsoUpdated(id);
  }
  if (restarted.length > 0) text += texts.restart(restarted);
  if (facts.agents.length === 0 && options.agents?.length !== 0) text += texts.NO_AGENT;
  if (list?.kind === "read" && list.withoutDetails.length > 0) text += texts.withoutDetails(list.withoutDetails);
  if (facts.newerCore !== null && facts.manager.usable)
    text += texts.newerCore(facts.newerCore, facts.coreVersion, facts.manager.name, facts.system.platform);
  if (facts.earlier.length > 0) text += texts.earlierCommands(facts.earlier, facts.system.platform);
  if (facts.pathFolder !== null) text += texts.notOnPath(facts.pathFolder, facts.system.platform);
  if (facts.otherOpum) text += texts.otherOpumFirst(facts.coreVersion, facts.otherOpum.path, facts.otherOpum.folder);
  text += texts.OTHER_AGENTS;
  if (changed) text += texts.next(present);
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
  const failed = (error: string): AsyncStartResult => ({ outcome: "failed", status: null, stdout: "", stderr: "", error, ending: "own", tries: 1 });
  return {
    probe: realProbe(env),
    installer: realInstallerDeps({ packageRoot }),
    ...agentParts(packageRoot),
    openQuestions: () => openQuestions(process.stdin, process.stdout),
    prepareInstall: (manager, args, watch) => {
      const file = managerExecutable(manager, env);
      if (file === null) return async () => failed(`'${manager}' is not on PATH`);
      try {
        const planned = planLaunch(file, manager === "npm" ? [...args, ...NPM_INSTALL_LIMITS] : args, env);
        const windowsVerbatimArguments = planned.windowsVerbatimArguments ?? false;
        // Core's own folder, so that a project's .npmrc can't redirect it.
        return () => startProgramAsync(planned.file, planned.argv, { cwd: packageRoot, neverForce: watch, windowsVerbatimArguments }, installEnv(manager, env));
      } catch (error) {
        if (!(error instanceof LaunchRefusedError)) throw error;
        const { message } = error;
        return async () => failed(message);
      }
    },
  };
}
