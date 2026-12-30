import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { main } from "../src/cli.js";
import type { InstallerDeps, VersionInfo } from "../src/installer/install.js";
import type { ManagerDetection } from "../src/installer/package-manager.js";
import type { AsyncStartResult, NeverForce } from "../src/launcher/start-program.js";
import { realProbe, runChecks } from "../src/setup/checks.js";
import { parseOptions } from "../src/setup/options.js";
import { makePlan } from "../src/setup/plan.js";
import { realSetupDeps, runSetup } from "../src/setup/run.js";
import * as t from "../src/setup/texts.js";
import type { ActionResult, AgentFound, AgentState, Facts, PickItem, Probe, SetupDeps, SkillList } from "../src/setup/types.js";

// OCORE-85 (6b): `opum setup` from its options to its last screen, with stand-ins for everything it starts.

const screen = (...lines: string[]) => `${lines.join("\n")}\n`;
const PACKAGES = { tasks: "@opum-ai/tasks", context: "@opum-ai/context", tracker: "@opum-ai/tracker" };
const CLAUDE: AgentFound = { id: "claude", version: "2.1.358", path: "/bin/claude" };
const CODEX: AgentFound = { id: "codex", version: "0.180.0", path: "/bin/codex" };
const SKILLS: SkillList = {
  kind: "read",
  withoutDetails: [],
  productNotes: {},
  skills: [
    { name: "diagrams", text: "Draw", needs: null, agents: ["claude"], notes: {}, held: true },
    { name: "one-agent", text: "Claude thing", needs: "Java 11", agents: ["claude"], notes: {}, held: false },
    { name: "both", text: "Both things", needs: null, agents: ["claude", "codex"], notes: { codex: "A remark" }, held: false },
  ],
};

interface World {
  system?: Partial<ReturnType<Probe["system"]>>;
  git?: string | null;
  bun?: string | null;
  unwritable?: boolean;
  inProject?: boolean;
  manager?: ManagerDetection;
  installed?: Record<string, string>;
  latest?: Record<string, VersionInfo | null>;
  elsewhere?: string[];
  agents?: AgentFound[];
  states?: Partial<Record<string, AgentState | null>>;
  skillsThrow?: boolean;
  /** The read of the list of skills waits, as it does on the network. */
  skillsHold?: boolean;
  /** Set while the read waits; call it to let the read finish. */
  skillsRelease?: () => void;
  terminal?: boolean;
  answers?: (boolean | null)[];
  picked?: readonly string[] | null;
  skills?: SkillList;
  /** By package or `bun`; absent means done. */
  installs?: Record<string, AsyncStartResult["outcome"]>;
  /** By plugin name or `marketplace`; absent means done. */
  actions?: Record<string, ActionResult>;
  /** After a stop or an install, the version that is all there, by package. */
  whole?: Record<string, string>;
  /** What the `opum` found first in PATH answers. */
  opum?: string | null;
  /** What `probe.where("opum")` answers; absent means the usual stand-in. */
  opumPath?: string | null;
  /** Whether `opum` is on PATH; absent means yes. */
  opumOnPath?: boolean;
  /** The manager's global root the installer reports; absent means the usual stand-in. */
  globalRoot?: string | null;
  wholeVersion?: Probe["wholeVersion"];
  linked?: boolean;
  /** Packages that npm reports installed and whose command then doesn't answer. */
  silent?: string[];
  /** Packages whose folder is there although they are not all there. */
  halfway?: string[];
  noNpm?: boolean;
  /** Plugins and the marketplace whose action takes long. */
  slow?: string[];
  /** Which part answers "stopped". */
  stop?: "find" | "state" | "skills" | "close";
  /** What a result of an install has besides its outcome. */
  ended?: Partial<AsyncStartResult>;
  /** Runs while something is under way: a lookup, an install, an agent's step. */
  during?: (what: string, watch?: NeverForce) => void;
}

async function setup(argv: string[], world: World = {}) {
  const state = { out: "", err: "", installs: [] as string[], actions: [] as string[], asked: [] as string[], lookups: [] as string[], managers: [] as string[], events: [] as string[], open: false };
  const closed = (what: string) => {
    expect([what, state.open]).toEqual([what, false]);
    state.events.push(what);
  };
  const installer: InstallerDeps = {
    detect: () => world.manager ?? { ok: true, manager: "npm" },
    globalRoot: () => (world.globalRoot === undefined ? "/g/lib/node_modules" : world.globalRoot),
    run: () => {
      throw new Error("setup starts its installs itself");
    },
    versionInfo: (_manager, name) => {
      state.lookups.push(name);
      world.during?.(`look ${name}`);
      if (world.latest && name in world.latest) return world.latest[name] ?? null;
      return { version: name === "@opum-ai/core" ? "1.0.3" : "1.0.2", deprecated: false };
    },
    installedVersion: (_manager, name) => world.installed?.[name] ?? null,
    listOnPath: () => [],
    detectPresence: (id) => (world.elsewhere?.includes(id) ? { command: `opum-${id}`, path: `/other/${id}`, legacy: false } : null),
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  const deps: SetupDeps = {
    installer,
    probe: {
      system: () => ({ platform: "linux", os: "Linux", arch: "x64", nodeVersion: "24.4.0", glibc: true, sudo: false, linuxIds: ["ubuntu", "debian"], ...world.system }),
      version: (command) => {
        world.during?.(`version ${command}`);
        return command === "git" ? (world.git === undefined ? "2.51.0" : world.git) : command === "bun" ? (world.bun ?? null) : command === "opum" ? (world.opum === undefined ? "1.0.3" : world.opum) : "11.21.3";
      },
      onPath: (command) => (command === "opum" ? (world.opumOnPath ?? true) : command === "npm" && !world.noNpm),
      linked: () => world.linked ?? false,
      wholeVersion: world.wholeVersion ?? ((_manager, _root, name) => world.whole?.[name] ??
        (!world.silent?.includes(name) && state.installs.some((spec) => spec.includes(`${name}@`) && (world.installs?.[name] ?? "done") === "done")
          ? "1.0.2"
          : world.halfway?.includes(name) ? null : (world.installed?.[name] ?? null))),
      present: (_root, name) => (world.halfway?.includes(name) ?? false) || world.installed?.[name] !== undefined,
      where: (command) => (command === "opum" ? (world.opumPath === undefined ? "/old/bin/bun" : world.opumPath) : "/old/bin/bun"),
      writable: () => !world.unwritable,
      inProject: () => world.inProject ?? false,
      coreVersion: () => "1.0.3",
    },
    agents: {
      find: async () => {
        closed("find");
        return world.stop === "find" ? { kind: "stopped" } : { kind: "found", agents: world.agents ?? [] };
      },
      state: async (agent) => {
        closed("state");
        if (world.stop === "state") return { kind: "stopped" };
        // Absent: nothing there yet. Null: the list of plugins can't be read.
        const known = world.states?.[agent.id];
        return known === undefined ? { marketplace: "missing", plugins: [] } : known;
      },
      command: (agent, action) => `${agent} add ${action.kind === "plugin" ? action.name : "marketplace"}`,
      run: async (agent, action, slow) => {
        const name = action.kind === "plugin" ? action.name : "marketplace";
        closed(`run ${name}`);
        state.actions.push(`${agent.id} ${name}`);
        world.during?.(`run ${name}`);
        if (world.slow?.includes(name)) slow();
        return world.actions?.[name] ?? { kind: "done" };
      },
    },
    readSkills: async () => {
      closed("skills");
      world.during?.(`read skills`);
      if (world.skillsHold) await new Promise<void>((resolve) => (world.skillsRelease = resolve));
      if (world.skillsThrow) throw new Error("unexpected");
      return world.stop === "skills" ? { kind: "stopped" } : (world.skills ?? SKILLS);
    },
    openQuestions: () => {
      const answers = [...(world.answers ?? [])];
      return {
        confirm: async (question) => {
          state.open = true;
          state.asked.push(question);
          const answer = answers.shift();
          return answer === undefined ? true : answer;
        },
        pick: async (list: string, _items: readonly PickItem[]) => {
          state.open = true;
          state.asked.push(list);
          return world.picked === undefined ? [] : world.picked;
        },
        close: () => {
          state.open = false;
          return world.stop === "close" ? "stopped" : "closed";
        },
      };
    },
    prepareInstall: (manager, args, watch) => {
      const spec = args[args.length - 1] as string;
      closed(`plan ${spec}`);
      return async () => {
        state.managers.push(manager);
        closed(`start ${spec}`);
        state.installs.push(spec);
        world.during?.(`install ${spec}`, watch);
        const name = spec.replace(/(?<=.)@[^@]*$/, "");
        const outcome = world.installs?.[name] ?? "done";
        const stderr = outcome === "failed" ? "npm says why\n" : "";
        return { outcome, status: outcome === "done" ? 0 : 1, stdout: "", stderr, ending: "own", tries: 1, ...world.ended };
      };
    },
  };
  const io = {
    terminal: world.terminal ?? false,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
  const code = await runSetup(argv, io, deps);
  return { code, ...state };
}

const BOTH = ["@opum-ai/tasks@1.0.2", "@opum-ai/context@1.0.2"];

test("S13: each option is read, and each wrong value is refused with exit 2", async () => {
  expect(parseOptions(["--yes", "--dry-run", "--products", "tracker,tasks", "--skills", "a, b,a", "--agents", "codex"])).toEqual({
    ok: true,
    options: { yes: true, dryRun: true, help: false, products: ["tasks", "tracker"], skills: ["a", "b"], agents: ["codex"] },
  });
  expect(parseOptions(["--products", "none", "--skills", "all", "--no-agents"])).toMatchObject({ options: { products: [], skills: "all", agents: [] } });
  expect(parseOptions(["--skills", "none"])).toMatchObject({ options: { skills: [] } });
  const wrong: [string[], string][] = [
    [["--json"], t.unknownOption("--json")],
    [["--product", "tasks"], t.unknownOption("--product")],
    [["--products", "lore"], t.unknownProduct("lore")],
    [["--products", "none,tasks"], t.unknownProduct("none")],
    [["--agents", "gemini"], t.unknownAgent("gemini")],
    [["--agents"], t.missingList("--agents")],
    [["--skills", "--yes"], t.missingList("--skills")],
    [["--yes", "--agents", "claude"], t.agentNotFound("claude")],
    [["--yes", "--skills", "nope"], t.unknownSkill("nope", ["one-agent", "both"])],
    [["--yes", "--skills", "diagrams"], t.skillHeld("diagrams")],
  ];
  for (const [argv, message] of wrong) {
    const run = await setup(argv, { agents: argv.includes("--skills") ? [CLAUDE] : [] });
      // Wrong words are refused before anything; what needs the checks comes after the first line.
      expect([argv, run.code, run.err, run.installs, run.actions]).toEqual([argv, 2, t.wrap(message), [], []]);
      expect(["", `${t.TITLE}${t.CHECKING}`]).toContain(run.out);
  }
  const other = await setup(["--yes", "--skills", "one-agent"], { agents: [CODEX] });
  expect([other.code, other.err]).toEqual([2, t.skillForOneAgent("one-agent", "claude", "codex")]);
  const help = await setup(["--help"]);
  expect([help.code, help.out]).toEqual([0, t.HELP]);
  const short = await setup(["-h"]);
  expect([short.code, short.out]).toEqual([0, t.HELP]);
});

test("S6: without a terminal and without --yes, nothing changes and the --yes command is shown", async () => {
  const run = await setup([], { agents: [CLAUDE] });
  expect([run.code, run.err, run.out, run.installs, run.actions]).toEqual([2, t.NO_TERMINAL, "", [], []]);
});

test("S7: --yes installs the products and their plugins, and leaves Tracker out without Bun", async () => {
  const run = await setup(["--yes"], { agents: [CLAUDE, CODEX] });
  expect(run.code).toBe(0);
  expect(run.installs).toEqual(BOTH);
  expect(run.asked).toEqual([]);
  expect(run.actions.filter((action) => action.startsWith("claude"))).toEqual(["claude marketplace", "claude opum-tasks", "claude opum-context"]);
  expect(run.out).toBe(screen(
    "Opum setup",
    "",
    "Checking this computer ...",
    "Checked   Linux x64, Node 24.4.0, npm 11.21.3, Git 2.51.0",
    "Found     Claude Code 2.1.358, Codex 0.180.0",
    "Core      1.0.3",
    "",
    "Setup also adds the plugins to Claude Code and Codex. To choose, stop here and",
    "run opum setup --agents claude (or codex), or opum setup --no-agents.",
    "",
    "Tracker was left out, because it needs Bun.",
    "  npm install -g --no-force --allow-scripts=bun bun",
    "  opum add tracker",
    "Installing Opum Tasks ...            1.0.2",
    "Installing Opum Context ...          1.0.2",
    "Claude Code: opum-tasks ...          done",
    "Codex: opum-tasks ...                done",
    "Claude Code: opum-context ...        done",
    "Codex: opum-context ...              done",
    "",
    "Done.",
    "Installed: Tasks and Context.",
    "Codex gets the skills of Tasks and Context. Their panes are in Claude Code only.",
    "Restart Claude Code and Codex to use the new plugins.",
    "For Gemini CLI and other agents, see https://opum.ai/docs/agents",
    "",
    "Next, in your repository:",
    "  opum tasks init",
    "  opum context init",
  ));
  const withBun = await setup(["--yes"], { bun: "1.3.14" });
  expect([withBun.code, withBun.installs]).toEqual([0, [...BOTH, "@opum-ai/tracker@1.0.2"]]);
  const byName = await setup(["--yes", "--products", "tracker"], { bun: "1.2.0" });
  expect([byName.code, byName.installs]).toEqual([6, []]);
  expect(byName.out).toContain("Not installed:\n  Opum Tracker: it needs Bun. To try again:\n");
});

test("S12: a second run with everything right starts nothing", async () => {
  const installed = { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" };
  const states = { claude: { marketplace: "added" as const, plugins: ["opum-tasks", "opum-context"] } };
  const run = await setup(["--yes"], { installed, states, agents: [CLAUDE] });
  expect([run.code, run.installs, run.actions]).toEqual([0, [], []]);
  expect(run.out).toContain("Opum Tracker 1.0.2 is already installed.\n\nDone. Nothing had to be changed.\nFor Gemini");
});

test("S3 and S14: each check that stops setup prints its text, exits 6 and installs nothing", async () => {
  const stops: [World, string][] = [
    [{ system: { platform: "freebsd", os: "freebsd" } }, t.unsupportedSystem("freebsd")],
    [{ system: { arch: "ia32" } }, t.unsupportedArch("ia32")],
    [{ system: { glibc: false } }, t.ALPINE],
    [{ system: { sudo: true } }, t.SUDO],
    [{ system: { nodeVersion: "20.20.2" } }, t.nodeTooOld("20.20.2", { page: t.DOWNLOAD_NODE })],
    [{ git: null }, t.gitMissing({ command: "sudo apt install git" })],
    [{ git: null, system: { platform: "darwin" } }, t.gitMissing({ command: "xcode-select --install" })],
    [{ git: null, system: { linuxIds: [] } }, t.gitMissing({ page: t.DOWNLOAD_GIT })],
    [{ inProject: true }, t.projectFolder("/g/lib/node_modules")],
    [{ unwritable: true }, t.npmNotWritable("/g/lib/node_modules", "linux")],
  ];
  for (const [world, message] of stops) {
    const run = await setup(["--yes"], world);
    expect([run.code, run.err, run.out, run.installs]).toEqual([6, t.wrap(message), `${t.TITLE}${t.CHECKING}`, []]);
  }
  const unreadable = await setup(["--yes"], { manager: { ok: false, kind: "unreadable", detail: "npm is not on PATH" } });
  expect([unreadable.code, unreadable.installs]).toEqual([6, []]);
  expect(unreadable.err.replace(/\n/g, " ")).toContain("could not tell which package manager installed it: npm is not on PATH");
});

test("2.9: --dry-run shows the commands and what is right, and starts nothing", async () => {
  const run = await setup(["--dry-run"], { installed: { [PACKAGES.tracker]: "1.0.2" }, agents: [CLAUDE] });
  expect([run.code, run.installs, run.actions]).toEqual([0, [], []]);
  expect(run.out).toBe(screen(
    "Opum setup --dry-run: nothing is changed.",
    "",
    "Checking this computer ...",
    "Setup would run:",
    "  npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2",
    "  npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2",
    "  claude add marketplace",
    "  claude add opum-tasks",
    "  claude add opum-context",
    "Already right:",
    "  Opum Tracker 1.0.2",
  ));
});

test("with a person: answers, the Bun question, the skill list, and nothing is read while programs run", async () => {
  const run = await setup([], { terminal: true, agents: [CLAUDE, CODEX], answers: [true, false, true, true], picked: ["both"] });
  expect(run.code).toBe(0);
  expect(run.asked.slice(0, 4)).toEqual([t.PRODUCT_QUESTIONS.tasks, t.PRODUCT_QUESTIONS.context, t.PRODUCT_QUESTIONS.tracker, t.bunQuestion(null)]);
  expect(run.asked[4]).toContain("  1  one-agent             Claude thing\n                           Claude Code only. Needs Java 11\n  2  both");
  expect(run.asked[4]).toContain("A remark");
  expect(run.installs).toEqual(["@opum-ai/tasks@1.0.2", "bun", "@opum-ai/tracker@1.0.2"]);
  expect(run.actions.filter((action) => action.startsWith("codex"))).toEqual(["codex marketplace", "codex opum-tasks", "codex both"]);
  expect(run.out).toContain("Installed: Tasks, Tracker, Bun, both in Claude Code, and both in Codex.\n");
  const no = await setup([], { terminal: true, answers: [true, true, true, false] });
  expect([no.code, no.installs]).toEqual([0, BOTH]);
  expect(no.out).toContain(t.bunRefused("linux"));
});

test("Ctrl-C ends with 130 and says what is done", async () => {
  const asking = await setup([], { terminal: true, answers: [true, null] });
  expect([asking.code, asking.installs]).toEqual([130, []]);
  expect(asking.out).toEndWith(t.stoppedAtQuestion("1.0.3"));
  const installing = await setup(["--yes"], { installs: { [PACKAGES.context]: "stopped" }, halfway: [PACKAGES.context], agents: [CLAUDE] });
  expect([installing.code, installing.actions]).toEqual([130, []]);
  expect(installing.out).toEndWith(t.stoppedBroken(["Opum Core 1.0.3", "Tasks"], "Opum Context", "npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2"));
  const plugin = await setup(["--yes"], { actions: { "opum-tasks": { kind: "stopped" } }, agents: [CLAUDE] });
  expect(plugin.code).toBe(130);
  expect(plugin.actions).toEqual(["claude marketplace", "claude opum-tasks"]);
  expect(plugin.out).toContain("Stopped in the middle of: opum-tasks in Claude Code.\n");
});

test("S14: what did not install is listed with its command, and the exit code is 6", async () => {
  const product = await setup(["--yes"], { installs: { [PACKAGES.tasks]: "failed" }, agents: [CLAUDE] });
  expect(product.code).toBe(6);
  expect(product.err).toBe("npm says why\n");
  expect(product.actions).toEqual(["claude marketplace", "claude opum-context"]);
  expect(product.out).toContain(
    "Done, but not everything was installed.\nInstalled: Context.\nNot installed:\n  Opum Tasks: npm ended with an error (its message is above). To try again:\n    opum add tasks\n",
  );
  // The list even asks for a newer Codex: the time limit is named, never the version.
  const plugin = await setup(["--yes"], { actions: { "opum-tasks": { kind: "timed-out", tries: 2 } }, skills: { ...SKILLS, oldest: { codex: "999.0.0" } }, agents: [CODEX] });
  expect(plugin.code).toBe(6);
  expect(plugin.out).toContain("  opum-tasks in Codex: no answer after 3 minutes, tried twice. To try again:\n    codex add opum-tasks\n");
  expect(plugin.out).not.toContain("or newer");
  const market = await setup(["--yes"], { actions: { marketplace: { kind: "failed", tries: 2 } }, agents: [CLAUDE] });
  expect([market.code, market.actions]).toEqual([0, ["claude marketplace", "claude opum-tasks", "claude opum-context"]]);
  const elsewhere = await setup(["--yes"], { states: { claude: { marketplace: "elsewhere", plugins: [] } }, agents: [CLAUDE] });
  expect([elsewhere.code, elsewhere.actions]).toEqual([6, []]);
  expect(elsewhere.out).toContain(t.wrap(t.pointsElsewhere("claude", true)));
  const refused = await setup(["--yes"], { latest: { [PACKAGES.tasks]: { version: "0.9.0", deprecated: false } } });
  expect([refused.code, refused.installs]).toEqual([6, ["@opum-ai/context@1.0.2"]]);
  const unread = await setup(["--yes", "--skills", "both"], { skills: { kind: "unreadable" }, agents: [CLAUDE] });
  expect([unread.code, unread.installs]).toEqual([6, BOTH]);
  expect(unread.out).toContain("    opum setup --skills both\n");
});

test("2.4: another tool owns Core; newer Core, earlier commands and elsewhere are named", async () => {
  const pnpm = await setup(["--yes"], { manager: { ok: false, kind: "pnpm", detail: "/p" }, agents: [CLAUDE] });
  expect([pnpm.code, pnpm.installs]).toEqual([6, []]);
  expect(pnpm.out).toContain("  pnpm add -g @opum-ai/tasks@1.0.2 @opum-ai/context@1.0.2\n");
  expect(pnpm.actions).toContain("claude opum-tasks");
  expect(pnpm.out).toContain("Checked   Linux x64, Node 24.4.0, pnpm 11.21.3, Git 2.51.0\n");
  const notes = await setup(["--yes"], {
    latest: { "@opum-ai/core": { version: "1.0.4", deprecated: false } },
    installed: { "@opum-ai/quest": "0.15.1" },
    elsewhere: ["tasks"],
  });
  expect(notes.out).toContain(t.fromElsewhere("tasks", "/other/tasks"));
  expect(notes.out).toContain(t.newerCore("1.0.4", "1.0.3", "npm", "linux"));
  expect(notes.out).toContain(t.earlierCommands([{ command: "quest", version: "0.15.1" }], "linux"));
  expect(notes.out).toContain(t.wrap(t.NO_AGENT));
});

test("--no-agents looks for no agent", async () => {
  const run = await setup(["--yes", "--no-agents"], { agents: [CLAUDE] });
  expect([run.code, run.actions]).toEqual([0, []]);
  expect(run.out).not.toContain(t.NO_AGENT);
});

test("main answers setup without running it", () => {
  let err = "";
  const io = { stdout: { write: () => {} }, stderr: { write: (chunk: string) => void (err += chunk) } };
  const none = { resolve: () => null, detect: () => null, list: () => [], run: () => ({ status: 0, signal: null }), rethrowSignal: () => 1 };
  expect([main(["setup"], io, none), err]).toEqual([2, "opum: start setup with the opum command\n"]);
});

test("the plan never installs Tracker without a Bun that suffices", () => {
  const facts = { products: [{ id: "tracker", kind: "missing" }], manager: { usable: true }, bunVersion: "1.3.13", states: {} };
  const choices = { products: ["tracker" as const], installBun: false, skills: [], agents: [] };
  const plan = makePlan(facts as unknown as Facts, choices, () => {
    throw new Error("no version is looked up");
  });
  expect(plan).toMatchObject({ steps: [], leftOut: ["tracker"] });
});

const at = (version: string): VersionInfo => ({ version, deprecated: false });

test("Tasks and Context are never installed at two versions", async () => {
  const latest = { [PACKAGES.tasks]: at("1.0.3"), [PACKAGES.context]: at("1.0.2") };
  const run = await setup(["--yes"], { latest, agents: [CLAUDE] });
  expect([run.code, run.installs, run.actions]).toEqual([6, [], []]);
  expect(run.err).toBe(t.wrap(
    "opum: pair context+tasks is out of step on the registry (@opum-ai/tasks 1.0.3, @opum-ai/context 1.0.2); refusing to move them to different versions\n",
  ));
  expect(run.out).toContain("    opum add context\n");
  const owned = await setup(["--yes"], { latest, manager: { ok: false, kind: "yarn", detail: "/y" } });
  expect([owned.code, /(tasks|context)@/.test(owned.out), owned.err.includes("out of step")]).toEqual([6, false, true]);
});

test("--dry-run starts with its title, and Bun is installed with npm whatever owns Core", async () => {
  const bare = await setup(["--dry-run"]);
  expect(bare.out).toBe(screen(
    "Opum setup --dry-run: nothing is changed.",
    "",
    "Checking this computer ...",
    "Tracker was left out, because it needs Bun.",
    "  npm install -g --no-force --allow-scripts=bun bun",
    "  opum add tracker",
    "Setup would run:",
    "  npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2",
    "  npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2",
  ));
  const world: World = { manager: { ok: true, manager: "bun" }, bun: "1.2.0", terminal: true };
  const shown = await setup(["--dry-run"], world);
  expect(shown.out).toContain("  npm install -g --no-force --allow-scripts=bun bun\n  bun add -g");
  const run = await setup([], world);
  expect(run.managers).toEqual(["bun", "bun", "npm", "bun"]);
});

test("another tool's commands name exact versions, under the rules of opum add", async () => {
  const manager: ManagerDetection = { ok: false, kind: "pnpm", detail: "/p" };
  const run = await setup(["--yes"], { manager });
  expect(run.out).toContain("    pnpm add -g @opum-ai/tasks@1.0.2\n");
  expect(run.out).toContain(
    "Tracker was left out, because it needs Bun.\n  npm install -g --no-force --allow-scripts=bun bun\n  pnpm add -g @opum-ai/tracker@1.0.2\n",
  );
  expect(run.out).not.toContain("opum add tracker");
  for (const info of [at("0.9.0"), { version: "1.0.2", deprecated: true }, null]) {
    const refused = await setup(["--yes"], { manager, latest: { [PACKAGES.tasks]: info } });
    expect([refused.code, refused.out.includes("tasks@")]).toEqual([6, false]);
    expect(refused.out).toContain("  Opum Tasks: no version could be installed (the message is above). To try again:\n    opum setup\n");
  }
});

test("after one unread answer nothing more is looked up", async () => {
  const offline = await setup(["--yes"], { latest: { [PACKAGES.tasks]: null, [PACKAGES.context]: null, "@opum-ai/core": null } });
  // One for the remarks, and one for the installs, which do not hang on the first.
  expect([offline.code, offline.lookups, offline.installs]).toEqual([6, ["@opum-ai/core", "@opum-ai/tasks"], []]);
  // The message is there once, although no further question went out.
  expect(offline.err.match(/^opum:/gm)).toHaveLength(1);
  const installed = { [PACKAGES.tasks]: "1.0.0", [PACKAGES.context]: "1.0.0" };
  const checked = await setup(["--yes"], { installed, latest: { [PACKAGES.tasks]: null } });
  expect([checked.code, checked.lookups]).toEqual([0, ["@opum-ai/tasks"]]);
});

// The real probe and the real start, with stand-in programs only.
test.skipIf(process.platform === "win32")("the real probe and start use what they find on the given PATH", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore85-")));
  try {
    const bin = join(base, "bin");
    const project = join(base, "project");
    mkdirSync(bin);
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, "npm"));
    mkdirSync(join(base, "shut"), { mode: 0o500 });
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("git", "echo git version 2.51.0");
    stub("npm", `echo "$@" >> ${join(base, "calls")}\necho 11.21.3`);
    stub("opum", "exit 0");
    const env = { packageRoot: base, path: [bin, "/bin"].join(delimiter), startFolder: project, home: join(base, "home") };
    const probe = realProbe(env);
    expect([probe.version("git"), probe.version("npm"), probe.version("bun"), probe.onPath("opum")]).toEqual(["2.51.0", "11.21.3", null, true]);
    expect([probe.inProject(join(project, "npm")), probe.inProject(bin), probe.inProject(join(base, "gone"))]).toEqual([true, false, false]);
    expect([probe.writable(join(base, "new", "deeper")), process.getuid?.() === 0 || !probe.writable(join(base, "shut"))]).toEqual([true, true]);
    expect(probe.system().nodeVersion).toBe(process.versions.node);

    rmSync(join(base, "calls"));
    const deps = realSetupDeps(base, env);
    expect(existsSync(join(base, "calls"))).toBe(false);
    const result = await deps.prepareInstall("npm", ["install", "-g", "x@1.0.0"], {})();
    expect([result.outcome, readFileSync(join(base, "calls"), "utf8")]).toEqual(["done", "install -g x@1.0.0 --fetch-timeout=120000 --fetch-retries=1\n"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("checks give no newer version for a deprecated or unreadable one", async () => {
  const facts = await runChecks({
    probe: {
      system: () => ({ platform: "win32", os: "Windows", arch: "arm64", nodeVersion: "22.0.0", glibc: true, sudo: false, linuxIds: [] }),
      version: () => "1.3.14",
      onPath: () => false,
      writable: () => true,
      inProject: () => false,
      coreVersion: () => "1.0.3",
      wholeVersion: (_m, _r, name) => (name === PACKAGES.tasks ? "1.0.0" : null),
      present: (_r, name) => name === PACKAGES.tasks,
      where: () => null,
    },
    installer: {
      detect: () => ({ ok: true, manager: "npm" }),
      globalRoot: () => "/u/npm/node_modules",
      installedVersion: (_m, name) => (name === PACKAGES.tasks ? "1.0.0" : null),
      versionInfo: (_m, name) => (name === PACKAGES.tasks ? { version: "1.0.2", deprecated: true } : null),
      detectPresence: () => null,
    } as Partial<InstallerDeps> as InstallerDeps,
    agents: { find: async () => ({ kind: "found", agents: [] }), state: async () => null, command: () => "", run: async () => ({ kind: "done" }) },
  });
  expect(facts).toMatchObject({
    ok: true,
    facts: { newerCore: null, pathFolder: "/u/npm", products: [{ kind: "installed" }, { kind: "missing" }, { kind: "missing" }] },
  });
});

test("a stop in any part ends with 130 and starts nothing", async () => {
  for (const stop of ["find", "state", "skills", "close"] as const) {
    const run = await setup([], { stop, terminal: true, agents: [CLAUDE], answers: [true, true, false] });
    expect([stop, run.code, run.installs, run.actions, run.err]).toEqual([stop, 130, [], [], ""]);
    expect(run.out).toEndWith(t.stoppedAtQuestion("1.0.3"));
  }
});

test("questions are closed before anything runs, and every install is planned before the first starts", async () => {
  const run = await setup([], { terminal: true, agents: [CLAUDE], answers: [true, true, false] });
  const order = run.events.filter((event) => /^(plan|start) /.test(event));
  expect(order).toEqual([...BOTH.map((spec) => `plan ${spec}`), ...BOTH.map((spec) => `start ${spec}`)]);
  expect(run.events.slice(0, 3)).toEqual(["find", "state", "skills"]);
});

test("the marketplace that is there is refreshed only when a plugin is to be installed", async () => {
  const added = (plugins: string[]) => ({ marketplace: "added" as const, plugins });
  const states = { claude: added([]), codex: added([]) };
  const updated = await setup(["--yes"], { states, agents: [CLAUDE, CODEX], actions: { marketplace: { kind: "done", alsoUpdated: true } } });
  expect(updated.code).toBe(0);
  expect(updated.out).toContain("Updating the Opum marketplace in Claude Code ...\n");
  expect(updated.out).toContain("Updating the Opum marketplace in Codex ...\n");
  expect(updated.out).toContain("Codex also updated your installed Opum plugins.\n");
  const quiet = await setup(["--yes"], { states, agents: [CODEX] });
  expect(quiet.out).not.toContain("also updated");

  for (const kind of ["failed", "timed-out"] as const) {
    const stale = await setup(["--yes"], { states, agents: [CLAUDE, CODEX], actions: { marketplace: { kind, tries: 1 } } });
    expect([stale.code, stale.actions.length]).toEqual([0, 6]);
    expect(stale.out).toContain(t.wrap(screen(
      "Claude Code couldn't update the Opum marketplace, so older versions may have been installed. To update later, run:",
      "  claude plugin marketplace update opum",
      "  claude plugin update opum-tasks@opum",
      "  claude plugin update opum-context@opum",
      "Codex couldn't update the Opum marketplace, so older versions may have been installed. To update later, run:",
      "  codex plugin marketplace upgrade opum",
      "Restart Claude Code and Codex to use the new plugins.",
    )));
  }
  // A marketplace that couldn't be added, so that nothing came from it, has no old copy to warn of.
  const none: ActionResult = { kind: "failed", tries: 2 };
  const bare = await setup(["--yes"], { agents: [CODEX], actions: { marketplace: none, "opum-tasks": none, "opum-context": none } });
  expect([bare.code, bare.actions.length, bare.out.includes("older versions")]).toEqual([6, 3, false]);

  const right = await setup(["--yes"], { states: { claude: added(["opum-tasks", "opum-context"]) }, agents: [CLAUDE] });
  expect(right.actions).toEqual([]);
  const failed = await setup(["--yes"], { states, agents: [CLAUDE], installs: { [PACKAGES.tasks]: "failed", [PACKAGES.context]: "failed" } });
  expect([failed.code, failed.actions]).toEqual([6, []]);
});

test("an install: the first press and the long wait are said, and a second press names the repair", async () => {
  const pressed = await setup(["--yes"], {
    installs: { [PACKAGES.tasks]: "stopped" },
    halfway: [PACKAGES.tasks],
    ended: { status: null, ending: "forced" },
    during: (_what, watch) => {
      watch?.onStillWorking?.();
      watch?.onFirstPress?.();
    },
  });
  expect([pressed.code, pressed.installs]).toEqual([130, ["@opum-ai/tasks@1.0.2"]]);
  expect(pressed.out).toContain(t.wrap(
    "Installing Opum Tasks ...            (still downloading) \nWaiting for npm to finish cleanly. This can take a few minutes. Press Ctrl-C again to stop at once.\n",
  ));
  expect(pressed.out).toEndWith(screen(
    "Stopped.",
    "Installed: Opum Core 1.0.3.",
    "Opum Tasks may not start now. To repair it, run:",
    "  npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2",
    "To go on, run: opum setup",
  ));
  // npm got through although it was asked to stop: the product counts, and nothing new starts.
  const whole = { [PACKAGES.tasks]: "1.0.2" };
  const through = await setup(["--yes"], { installs: { [PACKAGES.tasks]: "stopped" }, ended: { status: 0, ending: "asked" }, whole, agents: [CLAUDE] });
  expect([through.code, through.installs.length, through.actions]).toEqual([130, 1, []]);
  expect(through.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks"], null));
});

test.skipIf(process.platform === "win32")("a stop between two programs starts no further one", async () => {
  const press = (when: string) => (what: string) => void (what === when && process.emit("SIGINT"));
  const planning = await setup(["--yes"], { during: press(`look ${PACKAGES.context}`) });
  expect([planning.code, planning.installs]).toEqual([130, []]);
  const between = await setup(["--yes"], { during: press("install @opum-ai/tasks@1.0.2") });
  expect([between.code, between.installs]).toEqual([130, ["@opum-ai/tasks@1.0.2"]]);
  expect(between.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks"], null));
  const last = await setup(["--yes"], { during: press("install @opum-ai/context@1.0.2") });
  expect(last.code).toBe(130);
  const before = await setup(["--yes"], { during: press("install @opum-ai/context@1.0.2"), agents: [CLAUDE] });
  expect([before.code, before.actions]).toEqual([130, []]);
  // Nothing was under way, so nothing is named.
  expect(before.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks", "Context"], null));
  const agents = await setup(["--yes"], { during: press("run opum-tasks"), agents: [CLAUDE] });
  expect([agents.code, agents.actions]).toEqual([130, ["claude marketplace", "claude opum-tasks"]]);
  expect(agents.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks", "Context"], null));
  // Nothing is left listening.
  expect(process.listenerCount("SIGINT")).toBe(0);
});

test("what was typed is quoted, cleaned and cut in the two texts that repeat it", () => {
  const typed = `a\u001b[31m${"b".repeat(60)}`;
  const shown = `"a[31m${"b".repeat(35)}"`;
  expect(t.noSuchName(typed)).toBe(`There is no skill ${shown}. Please try again.\n`);
  expect(t.unknownOption(typed)).toBe(`opum: unknown option ${shown}. Run opum setup --help.\n`);
  expect(t.waitingFor("bun", "linux")).toStartWith("Waiting for Bun to finish cleanly.");
  expect([t.cantInstallWith("yarn"), t.cantInstallWith("pnpm")]).toEqual(["setup can't install with Yarn", "setup can't install with pnpm"]);
});

test("after a stop, the repair command is shown only when the product is not all there", async () => {
  const stop = { installs: { [PACKAGES.tasks]: "stopped" as const }, halfway: [PACKAGES.tasks] };
  // A first install that npm rolled back completely left nothing to repair.
  const undone = await setup(["--yes"], { installs: stop.installs, ended: { status: 1, ending: "own" } });
  expect(undone.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3"], null));
  const repair = "Opum Tasks may not start now. To repair it, run:\n  npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2\n";
  // Ended by itself, as after a Ctrl-C that reached npm directly, and yet incomplete.
  const broken = await setup(["--yes"], { ...stop, ended: { status: 1, ending: "own" } });
  expect([broken.code, broken.out.includes(repair)]).toEqual([130, true]);
  // Forced, and yet complete: nobody is frightened.
  const whole = await setup(["--yes"], { ...stop, ended: { status: null, ending: "forced" }, whole: { [PACKAGES.tasks]: "1.0.2" } });
  expect([whole.code, whole.out.includes("may not start")]).toEqual([130, false]);
  expect(whole.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks"], null));
  // Complete at another version: not installed by this run, and not broken.
  const old = await setup(["--yes"], { ...stop, whole: { [PACKAGES.tasks]: "1.0.0" } });
  expect(old.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3"], "Opum Tasks"));
  // A Bun that still starts is not broken.
  const bun = await setup([], { terminal: true, answers: [false, false, true, true], bun: "1.2.0", installs: { bun: "stopped" } });
  expect([bun.code, bun.out.includes("may not start")]).toEqual([130, false]);
});

test("the slow line, for a refresh too; installed plugins of a foreign marketplace are not missing", async () => {
  const states = { claude: { marketplace: "added" as const, plugins: [] } };
  const slow = await setup(["--yes"], { states, agents: [CLAUDE], slow: ["marketplace"] });
  expect(slow.out).toContain("Claude Code: marketplace ...         (still downloading)\n");
  const installed = { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" };
  const all = { claude: { marketplace: "elsewhere" as const, plugins: ["opum-tasks", "opum-context"] } };
  const done = await setup(["--yes"], { installed, states: all, agents: [CLAUDE] });
  expect([done.code, done.actions]).toEqual([0, []]);
  expect(done.out).not.toContain(t.NOT_INSTALLED);
  expect(done.out).toContain(t.wrap("The marketplace named opum in Claude Code points to another source, so setup left it alone.\n"));
  const one = { claude: { marketplace: "elsewhere" as const, plugins: ["opum-tasks"] } };
  const some = await setup(["--yes"], { installed, states: one, agents: [CLAUDE] });
  expect([some.code, some.out.includes("opum-context in Claude Code"), some.out.includes("opum-tasks in Claude Code")]).toEqual([6, true, false]);
  expect(some.out).toContain(`Not installed:\n  opum-context in Claude Code: ${t.marketplaceElsewhere}.\n`);
  // Found only by the step itself: no command is named there either.
  const late = await setup(["--yes"], { agents: [CLAUDE], actions: { marketplace: { kind: "elsewhere" } } });
  expect([late.code, late.actions, late.out.includes("claude add")]).toEqual([6, ["claude marketplace"], false]);
  expect(late.out).toContain(`  opum-tasks in Claude Code: ${t.marketplaceElsewhere}.\n  opum-context in Claude Code: ${t.marketplaceElsewhere}.\n`);
  // A dry run says it, and what stops Tracker, and still ends with 0.
  const dry = await setup(["--dry-run", "--products", "tracker,tasks"], { states: { claude: { marketplace: "elsewhere", plugins: [] } }, agents: [CLAUDE], manager: { ok: true, manager: "bun" }, noNpm: true });
  expect([dry.code, dry.out.includes("claude add"), dry.out.includes("points to another source"), dry.out.includes("Opum Tracker: it needs Bun")]).toEqual([0, false, true, true]);
});

test("without npm, a Bun-installed Core is not asked to install Bun with it", async () => {
  const world: World = { manager: { ok: true, manager: "bun" }, bun: "1.2.0", noNpm: true, terminal: true };
  const run = await setup([], world);
  expect([run.code, run.installs, run.asked.length]).toEqual([0, BOTH, 3]);
  expect(run.out).toContain(t.wrap(t.BUN_WITHOUT_NPM));
  const named = await setup(["--yes", "--products", "tracker"], world);
  expect([named.code, named.installs]).toEqual([6, []]);
  expect(named.out).toContain("  Opum Tracker: it needs Bun. To try again:\n    opum add tracker\n");
});

test("a lookup without an answer ends the lookups of the whole run", async () => {
  const installed = { [PACKAGES.tracker]: "1.0.0" };
  const run = await setup(["--yes"], { installed, latest: { [PACKAGES.tracker]: null } });
  // The lookup was only for a remark: the chosen products are installed all the same.
  expect([run.code, run.installs, run.err, run.out.includes("newer")]).toEqual([0, BOTH, "", false]);
  expect(run.lookups).toEqual([PACKAGES.tracker, PACKAGES.tasks, PACKAGES.context]);
  // Core alone answers with an error: the same.
  const core = await setup(["--yes"], { latest: { "@opum-ai/core": null } });
  expect([core.code, core.installs, core.err]).toEqual([0, BOTH, ""]);
});

test.skipIf(process.platform === "win32")("a package is all there only with its entry files and its commands", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore85-whole-")));
  try {
    const root = join(base, "lib", "node_modules");
    const folder = join(root, "@opum-ai", "tasks");
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(base, "bin"));
    const probe = realProbe({ packageRoot: base });
    const whole = () => probe.wholeVersion("npm", root, "@opum-ai/tasks");
    expect(whole()).toBeNull();
    writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" } }));
    writeFileSync(join(base, "bin", "opum-tasks"), "");
    expect(whole()).toBeNull();
    writeFileSync(join(base, "bin", "opum-tasks"), "#!/bin/sh\necho 1.0.2\n", { mode: 0o755 });
    chmodSync(join(base, "bin", "opum-tasks"), 0o755);
    expect(whole()).toBe("1.0.2");
    // The program itself comes in a package of its own for each platform.
    writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" }, optionalDependencies: { [`@opum-ai/tasks-${process.platform}-${process.arch}`]: "1.0.2" } }));
    expect(whole()).toBeNull();
    rmSync(join(base, "bin", "opum-tasks"));
    expect(whole()).toBeNull();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("with the list of marketplaces unread, nothing in that agent is touched, and the exit code says so", async () => {
  const states = { claude: { marketplace: "unreadable" as const, plugins: [] } };
  const run = await setup(["--yes"], { states, agents: [CLAUDE, CODEX] });
  expect([run.code, run.installs, run.actions.filter((action) => action.startsWith("claude"))]).toEqual([6, BOTH, []]);
  expect(run.out).toContain("Done, but not everything was installed.\nInstalled: Tasks, Context.\n");
  expect(run.out).toContain(t.wrap(
    "Setup couldn't read the list of marketplaces in Claude Code, so it changed nothing there. An old version can be the reason: update Claude Code, then run opum setup again.\n",
  ));
  expect(run.out).not.toContain(t.NOT_INSTALLED);
  const dry = await setup(["--dry-run"], { states, agents: [CLAUDE] });
  expect([dry.code, dry.out.includes("claude add"), dry.out.includes("list of marketplaces")]).toEqual([0, false, true]);
  const nothing = await setup(["--yes", "--products", "none"], { states, agents: [CLAUDE] });
  expect([nothing.code, nothing.out.includes("list of marketplaces")]).toEqual([0, false]);
});

test("a list of plugins that can't be read installs; a list of marketplaces found unreadable later touches nothing more", async () => {
  const blind = await setup(["--yes"], { states: { claude: null }, agents: [CLAUDE] });
  expect([blind.code, blind.actions]).toEqual([0, ["claude marketplace", "claude opum-tasks", "claude opum-context"]]);
  const late = await setup(["--yes"], { states: { claude: null }, agents: [CLAUDE], actions: { marketplace: { kind: "unreadable" } } });
  expect([late.code, late.actions]).toEqual([6, ["claude marketplace"]]);
  expect(late.out.split(t.wrap(t.marketplacesUnread("claude")))).toHaveLength(2);
});

test("a named skill with no agent for it says where it works; typed names are cleaned and cut", async () => {
  const none = await setup(["--yes", "--skills", "one-agent,both"]);
  expect(none.code).toBe(6);
  expect(none.out).toContain(`  one-agent: ${t.noAgentForIt}. To try again:\n    opum setup --skills one-agent\n`);
  expect(none.out).toContain(`  both: ${t.noAgentForIt}. To try again:\n`);
  const all = await setup(["--yes", "--skills", "all"]);
  expect(all.code).toBe(0);
  const long = `x\u001b${"y".repeat(60)}`;
  const shown = `"x${"y".repeat(39)}"`;
  for (const text of [t.unknownProduct(long), t.unknownAgent(long), t.unknownSkill(long, ["a"])]) expect(text).toContain(shown);
});

test("a skill reader that throws still lets the products install", async () => {
  const run = await setup(["--yes", "--skills", "both"], { skillsThrow: true, agents: [CLAUDE] });
  expect([run.code, run.installs]).toEqual([6, BOTH]);
  expect(run.out).toContain("  both: setup couldn't read the list of skills. To try again:\n");
});

test("a list reader that throws for a failed plugin's reason leaves the ordinary reason", async () => {
  const run = await setup(["--yes"], { skillsThrow: true, agents: [CLAUDE], actions: { "opum-tasks": { kind: "failed", tries: 2 } } });
  expect([run.code, run.installs]).toEqual([6, BOTH]);
  expect(run.out).toContain(`  opum-tasks in Claude Code: ${t.agentFailed("claude", 2)}. To try again:\n    claude add opum-tasks\n`);
  expect(run.out).not.toContain("or newer");
});

test("a product that is not all there is installed again, without a product question", async () => {
  const installed = { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2" };
  const run = await setup(["--products", "tasks,context"], { terminal: true, installed, halfway: [PACKAGES.tasks] });
  // No product was asked for; the repair alone brings the one Continue question.
  expect([run.code, run.installs, run.asked]).toEqual([0, ["@opum-ai/tasks@1.0.2"], [t.CONTINUE]]);
  expect(run.out).toContain("Installed: Tasks.\n");
  expect(run.out).not.toContain(t.alreadyInstalled("tasks", "1.0.2"));
  // Its folder alone, without a manifest, is the same: not a question either.
  const bare = await setup([], { terminal: true, halfway: [PACKAGES.tasks], answers: [false, false, true] });
  expect([bare.installs, bare.asked]).toEqual([
    ["@opum-ai/tasks@1.0.2"],
    [t.PRODUCT_QUESTIONS.context, t.PRODUCT_QUESTIONS.tracker, t.CONTINUE],
  ]);
});

test("the wait for npm or Bun names the open window on Windows only", () => {
  const rest = "Press Ctrl-C again to stop at once.\n";
  for (const [tool, name] of [["npm", "npm"], ["bun", "Bun"]] as const) {
    const start = `Waiting for ${name} to finish cleanly. This can take a few minutes. `;
    expect(t.waitingFor(tool, "win32")).toBe(`${start}Keep this window open. ${rest}`);
    expect(t.waitingFor(tool, "linux")).toBe(`${start}${rest}`);
    expect(t.waitingFor(tool, "darwin")).toBe(`${start}${rest}`);
  }
});

test("an older Bun that PATH still finds is said right below what was installed, with exit 6", async () => {
  const world: World = { terminal: true, answers: [false, false, true, true], bun: "1.2.0" };
  const run = await setup([], { ...world, during: (what) => void what });
  const remark = screen(
    "Bun 1.3.14 was installed, but this computer still finds Bun 1.2.0 first: /old/bin/bun",
    "Tracker needs the newer one. Remove the old one or move it behind the new one in PATH.",
    "Then open a new terminal and run: opum tracker",
  );
  const installed: Record<string, string> = {};
  const old = await setup([], { ...world, answers: [false, false, true, true], installed, during: (what) => void (what.startsWith("install bun") && (installed.bun = "1.3.14")) });
  expect([run.code, old.code]).toEqual([6, 6]);
  expect(old.out).toContain(t.wrap(`\nDone, but Opum Tracker can't start yet.\nInstalled: Tracker and Bun.\n${remark}`));
});

test("a failed product is not named under Next, and a failed marketplace add is named first", async () => {
  const half = await setup(["--yes"], { installs: { [PACKAGES.tasks]: "failed" } });
  expect([half.code, half.out.includes("opum tasks init"), half.out.includes("opum context init")]).toEqual([6, false, true]);
  const add = await setup(["--yes"], { agents: [CLAUDE], actions: { marketplace: { kind: "failed", tries: 2 }, "opum-tasks": { kind: "failed", tries: 2 } } });
  expect(add.out).toContain("To try again:\n    claude add marketplace\n    claude add opum-tasks\n");
});

test("a Ctrl-C during the first lookups ends with the stop words", async () => {
  const run = await setup([], { terminal: true, installed: { [PACKAGES.tasks]: "1.0.0" }, during: (what) => void (what === `look ${PACKAGES.tasks}` && process.emit("SIGINT")) });
  // No question comes after it.
  expect([run.code, run.installs, run.asked]).toEqual([130, [], []]);
  expect(run.out).toEndWith(t.stoppedAtQuestion("1.0.3"));
  expect(process.listenerCount("SIGINT")).toBe(0);
});

test("a skill reader that throws, a Bun-owned folder, --no-agents and held skills", async () => {
  const threw = await setup(["--yes", "--skills", "all"], { agents: [CLAUDE], skillsThrow: true });
  expect([threw.code, threw.installs]).toEqual([6, BOTH]);
  const shut = await setup(["--yes"], { manager: { ok: true, manager: "bun" }, unwritable: true });
  expect([shut.code, shut.installs]).toEqual([0, BOTH]);
  const npm = await setup(["--yes"], { unwritable: true });
  expect([npm.code, npm.installs]).toEqual([6, []]);
  const none = await setup(["--yes", "--no-agents"], {});
  expect(none.out).not.toContain("looked for the commands");
  // `all` takes no held skill.
  const all = await setup(["--yes", "--skills", "all"], { agents: [CLAUDE] });
  expect(all.actions.filter((action) => action.includes("diagrams"))).toEqual([]);
  expect(all.actions).toContain("claude both");
});

test.skipIf(process.platform === "win32")("an install starts in Core's own folder, not where setup was started", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore85-cwd-")));
  try {
    const bin = join(base, "bin");
    const core = join(base, "core");
    mkdirSync(bin);
    mkdirSync(core);
    mkdirSync(join(base, "start"));
    writeFileSync(join(bin, "npm"), `#!/bin/sh\npwd > ${join(base, "where")}\n`);
    chmodSync(join(bin, "npm"), 0o755);
    const deps = realSetupDeps(core, { path: [bin, "/bin"].join(delimiter), startFolder: join(base, "start"), home: join(base, "home") });
    const done = await deps.prepareInstall("npm", ["install", "-g", "x@1.0.0"], {})();
    expect(done).toMatchObject({ outcome: "done" });
    await deps.prepareInstall("npm", ["install", "-g", "x@1.0.0"], {})();
    expect(readFileSync(join(base, "where"), "utf8").trim()).toBe(core);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the platform program is missing after npm ends with 0: the first run already says so", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore92-native-")));
  try {
    const root = join(base, "lib", "node_modules");
    const folder = join(root, "@opum-ai", "tasks");
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(base, "bin"));
    const optionalDependencies = { [`@opum-ai/tasks-${process.platform}-${process.arch}`]: "1.0.2" };
    writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" }, optionalDependencies }));
    // The launcher itself answers, so only the look for the program can tell.
    writeFileSync(join(base, "bin", process.platform === "win32" ? "opum-tasks.cmd" : "opum-tasks"), process.platform === "win32" ? "@echo 1.0.2\r\n" : "#!/bin/sh\necho 1.0.2\n");
    chmodSync(join(base, "bin", process.platform === "win32" ? "opum-tasks.cmd" : "opum-tasks"), 0o755);
    const real = realProbe({ packageRoot: base });
    const run = await setup(["--yes"], { wholeVersion: (manager, _root, name) => real.wholeVersion(manager, root, name) });
    expect(run.code).not.toBe(0);
    expect(run.out).toContain("Opum Tasks: may not start now.");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// OCORE-95: an install the manager calls done is "Installed" only when the
// version that is all there is the step's, and the global folder can be read.
test("another version after a done install is never Installed, and its plugins aren't asked for", async () => {
  const run = await setup(["--yes"], { whole: { [PACKAGES.tasks]: "1.0.0" }, agents: [CLAUDE] });
  expect([run.code, run.installs]).toEqual([6, BOTH]);
  expect(run.actions).toEqual(["claude marketplace", "claude opum-context"]);
  expect(run.out).toContain(screen(
    "Not installed:",
    "  Opum Tasks: is still 1.0.0, not 1.0.2. To repair it, run:",
    "    npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2",
  ));
  expect(run.out).not.toContain("Installed: Tasks");
  expect(run.out).toContain("Installed: Context.\n");
});

test("a global folder that can't be read any more: may not start, never Installed", async () => {
  const run = await setup(["--yes"], { wholeVersion: () => null });
  expect([run.code, run.installs]).toEqual([6, BOTH]);
  expect(run.out).toContain(screen(
    "Not installed:",
    "  Opum Tasks: may not start now. To repair it, run:",
    "    npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2",
  ));
  expect(run.out).not.toContain("Installed: Tasks");
});

// OCORE-95: after a failed add of the marketplace the list still shows none of
// ours: no plugin is asked for, and each is named with the add command first.
test("no marketplace after a failed add: no plugin is asked for, each is named", async () => {
  for (const noMarket of [{ kind: "no-marketplace" as const, timedOut: false, tries: 2 }, { kind: "no-marketplace" as const, timedOut: true, tries: 2 }]) {
    const run = await setup(["--yes"], { agents: [CLAUDE], actions: { marketplace: noMarket } });
    expect([run.code, run.installs, run.actions]).toEqual([6, BOTH, ["claude marketplace"]]);
    const why = noMarket.timedOut ? t.noAnswer(3, 2) : t.agentFailed("claude", 2);
    expect(run.out).toContain(screen(
      "Not installed:",
      `  opum-tasks in Claude Code: ${why}. To try again:`,
      "    claude add marketplace",
      "    claude add opum-tasks",
      `  opum-context in Claude Code: ${why}. To try again:`,
      "    claude add marketplace",
      "    claude add opum-context",
    ));
  }
});

test("a failed marketplace add in an agent older than the marketplace asks for is named by version", async () => {
  const skills = { ...SKILLS, oldest: { claude: "2.1.400" } };
  const run = await setup(["--yes"], { agents: [CLAUDE], actions: { marketplace: { kind: "no-marketplace", timedOut: false, tries: 2 } }, skills });
  expect([run.code, run.actions]).toEqual([6, ["claude marketplace"]]);
  expect(run.out).toContain(screen(
    "Not installed:",
    "  opum-tasks in Claude Code: it needs Claude Code 2.1.400 or newer; you have 2.1.358. To update:",
    "    claude update",
    "  Then try again:",
    "    claude add marketplace",
    "    claude add opum-tasks",
    "  opum-context in Claude Code: it needs Claude Code 2.1.400 or newer; you have 2.1.358. To update:",
    "    claude update",
    "  Then try again:",
    "    claude add marketplace",
    "    claude add opum-context",
  ));
  // A timeout keeps the ordinary reason: there is no answer to compare with.
  const slow = await setup(["--yes"], { agents: [CLAUDE], actions: { marketplace: { kind: "no-marketplace", timedOut: true, tries: 2 } }, skills });
  expect(slow.out).toContain("  opum-tasks in Claude Code: no answer after 3 minutes, tried twice. To try again:");
  expect(slow.out).not.toContain("or newer");
});

test("another opum first in PATH is named; this Core by any way is not", async () => {
  const other = t.wrap(t.otherOpumFirst("1.0.3", "/old/bin/bun", "/g/bin"));
  for (const opum of ["0.9.0", null]) expect((await setup(["--yes"], { opum })).out).toContain(other);
  expect((await setup(["--yes"], {})).out).not.toContain("another opum");
});

test("a linked product without its program is left alone and reported", async () => {
  const run = await setup(["--yes"], { halfway: [PACKAGES.tasks], linked: true });
  expect(run.installs.join()).not.toContain("@opum-ai/tasks@");
  expect(run.out).toContain("Setup leaves it as it is.");
});

test("line and paragraph separators don't survive cleaning", () => {
  expect(t.cleaned("\u2028\u2029")).toBe("");
});

test("a plugin that failed in an agent older than the marketplace asks for says so", async () => {
  const failed: ActionResult = { kind: "failed", tries: 2 };
  const run = (agents: AgentFound[], oldest: Record<string, string>) =>
    setup(["--yes"], { agents, actions: { "opum-tasks": failed }, skills: { ...SKILLS, oldest } });
  // The whole block, word for word: the command to update stands alone on its line.
  const claude = await run([CLAUDE], { claude: "2.1.400" });
  expect(claude.out).toContain(screen(
    "Not installed:",
    "  opum-tasks in Claude Code: it needs Claude Code 2.1.400 or newer; you have 2.1.358. To update:",
    "    claude update",
    "  Then try again:",
    "    claude add opum-tasks",
  ));
  const codex = await run([CODEX], { codex: "999.0.0" });
  expect(codex.out).toContain(screen(
    "Not installed:",
    `  opum-tasks in Codex: it needs Codex 999.0.0 or newer; you have ${CODEX.version}. To update, if you installed Codex with npm:`,
    "    npm install -g --no-force @openai/codex@latest",
    "  Then try again:",
    "    codex add opum-tasks",
  ));
  // With the marketplace add failed too, its command stands first, both under "Then try again:".
  const first = await setup(["--yes"], {
    agents: [CLAUDE],
    actions: { marketplace: failed, "opum-tasks": failed },
    skills: { ...SKILLS, oldest: { claude: "2.1.400" } },
  });
  expect(first.out).toContain(screen(
    "    claude update",
    "  Then try again:",
    "    claude add marketplace",
    "    claude add opum-tasks",
  ));
  // Every other reason stays exactly as it is, also at the version the marketplace asks for.
  const ordinary = await run([CLAUDE], { claude: "2.1.358" });
  expect(ordinary.out).toContain(screen(
    "Not installed:",
    "  opum-tasks in Claude Code: Claude Code ended with an error, tried twice. To try again:",
    "    claude add opum-tasks",
  ));
  expect(ordinary.out).not.toContain("or newer");
  // In these blocks, no line indented by four contains ". " or ends with . or :.
  for (const out of [claude.out, codex.out, first.out, ordinary.out]) {
    const commands = out.split("Not installed:\n", 2)[1]?.split("\n").filter((line) => line.startsWith("    ")) ?? [];
    expect(commands.length).toBeGreaterThan(0);
    for (const line of commands) {
      expect(line).not.toContain(". ");
      expect(line).not.toMatch(/[.:]$/);
    }
  }
});

test("a Ctrl-C while the list is read for the last failure still ends with Stopped. and 130", async () => {
  const world: World = {
    agents: [CLAUDE],
    actions: { "opum-context": { kind: "failed", tries: 2 } },
    skills: { ...SKILLS, oldest: { claude: "2.1.400" } },
    skillsHold: true,
    during: (what) => void (what === "read skills" && process.emit("SIGINT")),
  };
  const done = setup(["--yes"], world);
  // The read hangs as it does on the network, with the signal already in; let it finish.
  while (world.skillsRelease === undefined) await new Promise((resolve) => setImmediate(resolve));
  world.skillsRelease();
  const run = await done;
  expect(run.code).toBe(130);
  expect(run.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks", "Context"], null));
  expect(run.out).not.toContain("Not installed:");
  expect(process.listenerCount("SIGINT")).toBe(0);
});

test("two agents and several failing plugins read the list once", async () => {
  const failed: ActionResult = { kind: "failed", tries: 2 };
  const skills = { ...SKILLS, oldest: { claude: "2.1.400", codex: "999.0.0" } };
  const run = await setup(["--yes"], { agents: [CLAUDE, CODEX], actions: { "opum-tasks": failed, "opum-context": failed }, skills });
  expect(run.code).toBe(6);
  expect(run.events.filter((event) => event === "skills")).toHaveLength(1);
  expect(run.out).toContain("it needs Claude Code 2.1.400");
  expect(run.out).toContain("it needs Codex 999.0.0");
});

test("a Ctrl-C while git or npm is asked ends with the stop words, not with a fault of theirs", async () => {
  const press = (what: string) => void (what === "version git" && process.emit("SIGINT"));
  // The stop left the question unanswered, which looks like no Git.
  const run = await setup(["--yes"], { git: null, during: press });
  expect([run.code, run.err, run.installs]).toEqual([130, "", []]);
  expect(run.out).toEndWith(t.stoppedAtQuestion("1.0.3"));
});

test("names that can't be looked up in an unreadable list are still cleaned before they are printed", async () => {
  const typed = `a\u001b[31m\u2028\u2029${"b".repeat(60)}`;
  const run = await setup(["--yes", "--skills", typed], { agents: [CLAUDE], skills: { kind: "unreadable" } });
  const shown = `a[31m${"b".repeat(35)}`;
  expect(run.out).toContain(`  ${shown}: ${t.skillsUnread}. To try again:\n    opum setup --skills ${shown}\n`);
  expect(t.noSuchName("\u2028x\u2029")).toBe('There is no skill "x". Please try again.\n');
});

test("a Bun-installed product that is not all there is put back with --force", async () => {
  const bun = { ok: true, manager: "bun" } as const;
  const world: World = { manager: bun, installed: { [PACKAGES.context]: "1.0.2" }, halfway: [PACKAGES.tasks] };
  const run = await setup(["--dry-run", "--products", "tasks"], world);
  expect(run.out).toContain("bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2");
  // A product that was simply missing needs no force, but its repair after a stop does.
  const fresh = await setup(["--dry-run", "--products", "tasks"], { manager: bun });
  expect(fresh.out).not.toContain("--force");
  const halfway: string[] = [];
  const stop = await setup(["--yes", "--products", "tasks"], { manager: bun, installs: { [PACKAGES.tasks]: "stopped" }, halfway, during: (what) => void (what.startsWith("install") && halfway.push(PACKAGES.tasks)) });
  expect(stop.out).toContain("  bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2\n");
});

// OCORE-93: on Windows the run ends with the one PowerShell line, after a printed
// `opum` command, when the installed opum is a .cmd file. Made-up lookups, not a
// real Windows: `opumPath` is what probe.where("opum") answers.
const win32 = { platform: "win32", os: "Windows" } as const;

test("OCORE-93: win32 with opum.cmd, stopped with Ctrl-C at a question: the line is last, once", async () => {
  const run = await setup([], { terminal: true, answers: [true, null], system: win32, opumPath: "C:\\npm\\opum.cmd" });
  expect([run.code, run.installs]).toEqual([130, []]);
  expect(run.out.split(t.POWERSHELL)).toHaveLength(2);
  expect(run.out).toEndWith(`${t.stoppedAtQuestion("1.0.3")}\n${t.POWERSHELL}\n`);
});

test("OCORE-93: no line with opum.exe on win32, nor on darwin and linux", async () => {
  const exe = await setup([], { terminal: true, answers: [true, null], system: win32, opumPath: "C:\\bun\\opum.exe" });
  expect([exe.code, exe.out.includes(t.POWERSHELL)]).toEqual([130, false]);
  for (const platform of ["darwin", "linux"] as const) {
    const run = await setup([], { terminal: true, answers: [true, null], system: { platform }, opumPath: "C:\\npm\\opum.cmd" });
    expect([platform, run.code, run.out.includes(t.POWERSHELL)]).toEqual([platform, 130, false]);
  }
});

test("OCORE-93: win32 without a printed opum command: no line; --help: no line", async () => {
  const installed = { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" };
  const states = { claude: { marketplace: "added" as const, plugins: ["opum-tasks", "opum-context"] } };
  const right = await setup(["--yes"], { installed, states, agents: [CLAUDE], system: win32, opumPath: "C:\\npm\\opum.cmd" });
  expect([right.code, right.out.includes(t.POWERSHELL)]).toEqual([0, false]);
  const help = await setup(["--help"], { system: win32, opumPath: "C:\\npm\\opum.cmd" });
  expect([help.code, help.out]).toEqual([0, t.HELP]);
});

test("OCORE-93: win32, opum not on PATH, opum.cmd in the manager's folder: the line", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ocore93-"));
  try {
    writeFileSync(join(folder, "opum.cmd"), "");
    const run = await setup([], { terminal: true, answers: [true, null], system: win32, opumPath: null, opumOnPath: false, globalRoot: join(folder, "npm") });
    expect([run.code, run.out.split(t.POWERSHELL).length]).toEqual([130, 2]);
    expect(run.out).toEndWith(`${t.stoppedAtQuestion("1.0.3")}\n${t.POWERSHELL}\n`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// ---- OCORE-95: the line, the one question, and the repair with Bun ----------

const ALL = { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" };
const LINE_BOTH = t.wrap(
  "Setup also adds the plugins to Claude Code and Codex. To choose, stop here and run opum setup --agents claude (or codex), or opum setup --no-agents.\n",
);
const LINE_ONE = t.wrap("Setup also adds the plugins to Claude Code. To leave it out, stop here and run opum setup --no-agents.\n");

test("the line names the agents setup will change, and only where something can change", async () => {
  const run = await setup(["--yes"], { agents: [CLAUDE, CODEX] });
  expect(run.out).toContain(`Core      1.0.3\n\n${LINE_BOTH}\n`);
  const one = await setup(["--yes"], { agents: [CLAUDE] });
  expect(one.out).toContain(LINE_ONE);
  // One of two with everything already in: only the other is named, and --agents is the way out.
  const full = { claude: { marketplace: "added" as const, plugins: ["opum-tasks", "opum-context"] } };
  const half = await setup(["--yes"], { agents: [CLAUDE, CODEX], states: full });
  expect(half.out).toContain(t.wrap("Setup also adds the plugins to Codex. To leave it out, stop here and run opum setup --agents claude.\n"));
  expect(half.out).not.toContain("Setup also adds the plugins to Claude Code");
  // An agent whose marketplace can't be read is not named either.
  const unread = await setup(["--yes"], { states: { claude: { marketplace: "unreadable" as const, plugins: [] } }, agents: [CLAUDE, CODEX] });
  expect(unread.out).toContain(t.wrap("Setup also adds the plugins to Codex. To leave it out, stop here and run opum setup --agents claude.\n"));
  expect(unread.out).not.toContain("Setup also adds the plugins to Claude Code");
  // --agents and --no-agents leave the line out; --dry-run too.
  const chosen = await setup(["--yes", "--agents", "codex"], { agents: [CLAUDE, CODEX] });
  expect(chosen.out).not.toContain("Setup also adds");
  const none = await setup(["--yes", "--no-agents"], { agents: [CLAUDE, CODEX] });
  expect(none.out).not.toContain("Setup also adds");
  const dry = await setup(["--dry-run"], { agents: [CLAUDE, CODEX] });
  expect(dry.out).not.toContain("Setup also adds");
  // Nothing to change anywhere: no line.
  const right = await setup(["--yes"], { installed: ALL, states: full, agents: [CLAUDE] });
  expect(right.out).not.toContain("Setup also adds");
  // When setup asks, the line stands right after the header, before the questions.
  const asked = await setup([], { terminal: true, agents: [CLAUDE], answers: [false, false, false] });
  expect(asked.out).toContain(`Core      1.0.3\n\n${LINE_ONE}\n`);
});

test("with only Tracker chosen there is no plugin, so no agent is named", async () => {
  const run = await setup(["--yes", "--products", "tracker"], { installed: { [PACKAGES.tracker]: "1.0.2" }, agents: [CLAUDE] });
  expect([run.code, run.installs, run.actions]).toEqual([0, [], []]);
  expect(run.out).not.toContain("Setup also adds");
  expect(run.out).toContain("Done. Nothing had to be changed.");
});

test("the line names an agent when a named skill or a wanted plugin is missing there, and only then", async () => {
  // Skills named with --skills are plugins too, also without a product that has one.
  for (const products of ["tracker", "none"]) {
    const skills = await setup(["--yes", "--products", products, "--skills", "all"], { agents: [CLAUDE] });
    expect(skills.actions.length).toBeGreaterThan(1);
    expect(skills.out).toContain("Setup also adds");
  }
  // Every product is there, but only the named ones get a plugin.
  for (const products of ["tracker", "none"]) {
    const none = await setup(["--yes", "--products", products], { installed: ALL, agents: [CLAUDE] });
    expect([none.code, none.installs, none.actions]).toEqual([0, [], []]);
    expect(none.out).not.toContain("Setup also adds");
  }
  const states = { claude: { marketplace: "added" as const, plugins: ["opum-tasks"] } };
  const other = await setup(["--yes", "--products", "tasks"], { installed: ALL, states, agents: [CLAUDE] });
  expect([other.code, other.actions]).toEqual([0, []]);
  expect(other.out).not.toContain("Setup also adds");
});

test("Continue is asked once right before changes no one asked about; No changes nothing", async () => {
  const states = { claude: { marketplace: "added" as const, plugins: ["opum-tasks"] } };
  const argv = ["--products", "tasks,context,tracker", "--skills", "none"];
  const yes = await setup(argv, { terminal: true, installed: ALL, states, agents: [CLAUDE], answers: [true] });
  expect([yes.code, yes.installs, yes.actions, yes.asked]).toEqual([0, [], ["claude marketplace", "claude opum-context"], [t.CONTINUE]]);
  const no = await setup(argv, { terminal: true, installed: ALL, states, agents: [CLAUDE], answers: [false] });
  expect([no.code, no.installs, no.actions, no.asked]).toEqual([0, [], [], [t.CONTINUE]]);
  expect(no.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);
  const stopped = await setup(argv, { terminal: true, installed: ALL, states, agents: [CLAUDE], answers: [null] });
  expect([stopped.code, stopped.installs, stopped.actions]).toEqual([130, [], []]);
  expect(stopped.out).toEndWith(t.stoppedAtQuestion("1.0.3"));
  // Everything already in: no line, no question, nothing started.
  const full = { claude: { marketplace: "added" as const, plugins: ["opum-tasks", "opum-context"] } };
  const quiet = await setup(argv, { terminal: true, installed: ALL, states: full, agents: [CLAUDE] });
  expect([quiet.code, quiet.installs, quiet.actions, quiet.asked]).toEqual([0, [], [], []]);
  expect(quiet.out).not.toContain("Setup also adds");
  expect(quiet.out).not.toContain(t.CONTINUE);
  // A fresh machine asks the product questions and the skill list, and no Continue.
  const fresh = await setup([], { terminal: true, agents: [CLAUDE], answers: [true, false, false] });
  expect(fresh.asked.slice(0, 3)).toEqual([t.PRODUCT_QUESTIONS.tasks, t.PRODUCT_QUESTIONS.context, t.PRODUCT_QUESTIONS.tracker]);
  expect(fresh.asked).not.toContain(t.CONTINUE);
  // A repair with npm asks Continue too, and says nothing about Bun.
  const broken = await setup([], { terminal: true, installed: { [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" }, halfway: [PACKAGES.tasks] });
  expect([broken.code, broken.installs, broken.asked]).toEqual([0, ["@opum-ai/tasks@1.0.2"], [t.CONTINUE]]);
  expect(broken.out).not.toContain("Repairing with Bun");
});

const BUN: ManagerDetection = { ok: true, manager: "bun" };
const SENTENCE = t.wrap(t.BUN_FORCE);

test("a repair with Bun says the sentence and asks once; No leaves it out and goes on", async () => {
  const world: World = { terminal: true, manager: BUN, installed: { [PACKAGES.tracker]: "1.0.2" }, halfway: [PACKAGES.tasks] };
  const yes = await setup([], { ...world, answers: [true, true] });
  expect([yes.code, yes.installs]).toEqual([0, ["@opum-ai/tasks@1.0.2", "@opum-ai/context@1.0.2"]]);
  expect(yes.asked).toEqual([t.PRODUCT_QUESTIONS.context, t.CONTINUE]);
  expect(yes.out.indexOf(SENTENCE)).toBeLessThan(yes.out.indexOf("Installing"));
  const no = await setup([], { ...world, answers: [true, false] });
  expect([no.code, no.installs]).toEqual([6, ["@opum-ai/context@1.0.2"]]);
  expect(no.out).toContain(t.notInstalled("Opum Tasks", t.bunRepairLeftOut, "bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2"));
  expect(no.out).toContain("Installed: Context.\n");
  // With only the repair to do, No leaves nothing: the run ends with 0.
  const only = await setup([], { terminal: true, manager: BUN, installed: ALL, halfway: [PACKAGES.tasks], answers: [false] });
  expect([only.code, only.installs]).toEqual([0, []]);
  expect(only.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);
  // --yes prints the sentence and goes on without asking.
  const auto = await setup(["--yes"], { manager: BUN, installed: { [PACKAGES.tracker]: "1.0.2" }, halfway: [PACKAGES.tasks] });
  expect([auto.code, auto.installs, auto.asked]).toEqual([0, ["@opum-ai/tasks@1.0.2", "@opum-ai/context@1.0.2"], []]);
  expect(auto.out).toContain(SENTENCE);
  // Without a terminal and without --yes nothing runs at all: exit 2, nothing printed.
  const pipe = await setup([], { manager: BUN, installed: ALL, halfway: [PACKAGES.tasks] });
  expect([pipe.code, pipe.err, pipe.out, pipe.installs]).toEqual([2, t.NO_TERMINAL, "", []]);
  // --dry-run: the sentence stands under the step.
  const dry = await setup(["--dry-run", "--products", "tasks"], { manager: BUN, installed: { [PACKAGES.context]: "1.0.2" }, halfway: [PACKAGES.tasks] });
  expect(dry.out).toContain(`  bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2\n${t.bunForceUnderStep()}\n`);
});

test("No at Continue leaves a product and its plugin out together; without an earlier question it ends everything", async () => {
  // Claude Code is there and has neither plugin.
  const states = { claude: { marketplace: "missing" as const, plugins: [] } };
  // A product question came before (Context was asked for): the other steps go
  // on, but neither the repair of Tasks nor its plugin is installed.
  const asked = await setup([], {
    terminal: true,
    manager: BUN,
    installed: { [PACKAGES.tracker]: "1.0.2" },
    halfway: [PACKAGES.tasks],
    states,
    agents: [CLAUDE],
    answers: [true, false],
  });
  expect([asked.code, asked.installs, asked.actions]).toEqual([6, ["@opum-ai/context@1.0.2"], ["claude marketplace", "claude opum-context"]]);
  expect(asked.out).toContain(t.notInstalled("Opum Tasks", t.bunRepairLeftOut, "bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2"));
  // Nothing was asked before (all products are there): No at the one Continue
  // question ends everything, in no agent either.
  const only = await setup(["--products", "tasks,context,tracker", "--skills", "none"], {
    terminal: true,
    manager: BUN,
    installed: ALL,
    halfway: [PACKAGES.tasks],
    states,
    agents: [CLAUDE],
    answers: [false],
  });
  expect([only.code, only.installs, only.actions, only.asked]).toEqual([0, [], [], [t.CONTINUE]]);
  expect(only.out).toContain(
    t.notInstalled("Opum Tasks", t.bunRepairLeftOut, "bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2"),
  );
  expect(only.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);
});

test("a picked skill is a Yes, an empty pick isn't", async () => {
  const world = { terminal: true, installed: ALL, agents: [CLAUDE], states: { claude: { marketplace: "missing" as const, plugins: [] } } };
  const picked = await setup([], { ...world, picked: ["both"] });
  expect(picked.asked).not.toContain(t.CONTINUE);
  expect(picked.actions).toContain("claude both");
  const none = await setup([], { ...world, picked: [], answers: [false] });
  expect([none.asked.at(-1), none.actions]).toEqual([t.CONTINUE, []]);
});

test("No with nothing left to do still lists what isn't installed", async () => {
  // Context was refused in its question, so the person was asked; No to the
  // repair of Tasks leaves no step, and the left-out product is named.
  const run = await setup([], {
    terminal: true,
    manager: BUN,
    installed: { [PACKAGES.tracker]: "1.0.2" },
    halfway: [PACKAGES.tasks],
    states: { claude: { marketplace: "added" as const, plugins: ["opum-tasks", "opum-context"] } },
    agents: [CLAUDE],
    answers: [false, false],
  });
  expect([run.code, run.installs, run.actions]).toEqual([0, [], []]);
  expect(run.out).toContain(t.notInstalled("Opum Tasks", t.bunRepairLeftOut, "bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2"));
  expect(run.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);
});

test("an agent too old for its marketplaces is named by version, not by the unreadable list", async () => {
  const states = { claude: { marketplace: "unreadable" as const, plugins: [] } };
  const skills = { ...SKILLS, oldest: { claude: "2.1.400" } };
  const old = await setup(["--yes"], { states, skills, agents: [CLAUDE] });
  expect(old.code).toBe(6);
  expect(old.out).toContain(t.wrap(t.agentTooOld("claude", "2.1.400", "2.1.358")));
  expect(old.out).not.toContain(t.wrap(t.marketplacesUnread("claude")));
  // Without a known version the ordinary words stay.
  const blind = await setup(["--yes"], { states, skills, agents: [{ ...CLAUDE, version: null }] });
  expect(blind.code).toBe(6);
  expect(blind.out).toContain(t.wrap(t.marketplacesUnread("claude")));
  expect(blind.out).not.toContain("or newer");
  // A list of skills that can't be read: the ordinary words, as today.
  const noList = await setup(["--yes"], { states, skillsThrow: true, agents: [CLAUDE] });
  expect(noList.out).toContain(t.wrap(t.marketplacesUnread("claude")));
});

test("a leftover command in the manager's folder is not elsewhere, however the folder is written", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore95-leftover-")));
  try {
    // The command folder reached behind a link, written with a slash at the end.
    const real = join(base, "real");
    mkdirSync(real);
    symlinkSync(real, join(base, "bin"), "dir");
    mkdirSync(join(base, "lib", "node_modules"), { recursive: true });
    writeFileSync(join(real, "opum-tasks"), "");
    const check = (platform: NodeJS.Platform, folder: string, found: string, root: string) =>
      runChecks({
        probe: {
          system: () => ({ platform, os: "X", arch: "x64", nodeVersion: "22.0.0", glibc: true, sudo: false, linuxIds: [] }),
          version: () => "2.51.0",
          onPath: () => false,
          writable: () => true,
          inProject: () => false,
          coreVersion: () => "1.0.3",
          wholeVersion: () => null,
          present: () => false,
          where: () => null,
          commandFolder: () => folder,
        },
        installer: {
          detect: () => ({ ok: true, manager: "npm" }),
          globalRoot: () => root,
          installedVersion: () => null,
          versionInfo: () => null,
          detectPresence: (id) => (id === "tasks" ? { command: "opum-tasks", path: found, legacy: false } : null),
        } as Partial<InstallerDeps> as InstallerDeps,
        agents: { find: async () => ({ kind: "found", agents: [] }), state: async () => null, command: () => "", run: async () => ({ kind: "done" }) },
      });
    const missing = { kind: "missing" };
    expect(await check("linux", `${join(base, "bin")}/`, join(real, "opum-tasks"), join(base, "lib", "node_modules"))).toMatchObject({
      ok: true,
      facts: { products: [missing, missing, missing] },
    });
    // A command of ours that lies in another place stays elsewhere.
    mkdirSync(join(base, "other"));
    expect(await check("linux", `${join(base, "bin")}/`, join(base, "other", "opum-tasks"), join(base, "lib", "node_modules"))).toMatchObject({
      ok: true,
      facts: { products: [{ kind: "elsewhere" }, missing, missing] },
    });
    // On Windows the capitals don't matter; the real folder is written another way.
    mkdirSync(join(base, "win", "bin"), { recursive: true });
    writeFileSync(join(base, "win", "bin", "opum-tasks"), "");
    expect(await check("win32", `${join(base, "win", "BIN")}/`, join(base, "win", "bin", "opum-tasks"), join(base, "win", "lib", "node_modules"))).toMatchObject({
      ok: true,
      facts: { products: [missing, missing, missing] },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
