import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  terminal?: boolean;
  answers?: (boolean | null)[];
  picked?: readonly string[] | null;
  skills?: SkillList;
  /** By package or `bun`; absent means done. */
  installs?: Record<string, AsyncStartResult["outcome"]>;
  /** By plugin name or `marketplace`; absent means done. */
  actions?: Record<string, ActionResult>;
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
    globalRoot: () => "/g/lib/node_modules",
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
      version: (command) => (command === "git" ? (world.git === undefined ? "2.51.0" : world.git) : command === "bun" ? (world.bun ?? null) : "11.21.3"),
      onPath: (command) => command === "opum",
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
        return world.stop === "state" ? { kind: "stopped" } : (world.states?.[agent.id] ?? null);
      },
      command: (agent, action) => `${agent} add ${action.kind === "plugin" ? action.name : "marketplace"}`,
      run: async (agent, action) => {
        const name = action.kind === "plugin" ? action.name : "marketplace";
        closed(`run ${name}`);
        state.actions.push(`${agent.id} ${name}`);
        world.during?.(`run ${name}`);
        return world.actions?.[name] ?? { kind: "done" };
      },
    },
    readSkills: async () => {
      closed("skills");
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
    expect([argv, run.code, run.err, run.out, run.installs, run.actions]).toEqual([argv, 2, message, "", [], []]);
  }
  const other = await setup(["--yes", "--skills", "one-agent"], { agents: [CODEX] });
  expect([other.code, other.err]).toEqual([2, t.skillForOneAgent("one-agent", "claude", "codex")]);
  const help = await setup(["--help"]);
  expect([help.code, help.out]).toEqual([0, t.HELP]);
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
    "Checked   Linux x64, Node 24.4.0, npm 11.21.3, Git 2.51.0",
    "Found     Claude Code 2.1.358, Codex 0.180.0",
    "Core      1.0.3",
    "",
    "Tracker was left out, because it needs Bun.",
    "  npm install -g --allow-scripts=bun bun",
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
    expect([run.code, run.err, run.out, run.installs]).toEqual([6, message, "", []]);
  }
  const unreadable = await setup(["--yes"], { manager: { ok: false, kind: "unreadable", detail: "npm is not on PATH" } });
  expect([unreadable.code, unreadable.installs]).toEqual([6, []]);
  expect(unreadable.err).toContain("could not tell which package manager installed it: npm is not on PATH");
});

test("2.9: --dry-run shows the commands and what is right, and starts nothing", async () => {
  const run = await setup(["--dry-run"], { installed: { [PACKAGES.tracker]: "1.0.2" }, agents: [CLAUDE] });
  expect([run.code, run.installs, run.actions]).toEqual([0, [], []]);
  expect(run.out).toBe(screen(
    "Opum setup --dry-run: nothing is changed.",
    "",
    "Setup would run:",
    "  npm install -g --ignore-scripts @opum-ai/tasks@1.0.2",
    "  npm install -g --ignore-scripts @opum-ai/context@1.0.2",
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
  const installing = await setup(["--yes"], { installs: { [PACKAGES.context]: "stopped" }, agents: [CLAUDE] });
  expect([installing.code, installing.actions]).toEqual([130, []]);
  expect(installing.out).toEndWith(t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks"], "Opum Context"));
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
  const plugin = await setup(["--yes"], { actions: { "opum-tasks": { kind: "timed-out", tries: 2 } }, agents: [CODEX] });
  expect(plugin.code).toBe(6);
  expect(plugin.out).toContain("  opum-tasks in Codex: no answer after 3 minutes, tried twice. To try again:\n    codex add opum-tasks\n");
  const market = await setup(["--yes"], { actions: { marketplace: { kind: "failed", tries: 2 } }, agents: [CLAUDE] });
  expect([market.code, market.actions]).toEqual([0, ["claude marketplace", "claude opum-tasks", "claude opum-context"]]);
  const elsewhere = await setup(["--yes"], { states: { claude: { marketplace: "elsewhere", plugins: [] } }, agents: [CLAUDE] });
  expect([elsewhere.code, elsewhere.actions]).toEqual([6, []]);
  expect(elsewhere.out).toContain("The marketplace named opum in Claude Code points somewhere else, so setup left it alone.\n");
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
  expect(notes.out).toContain(t.NO_AGENT);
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
  expect(run.err).toBe(
    "opum: pair context+tasks is out of step on the registry (@opum-ai/tasks 1.0.3, @opum-ai/context 1.0.2); refusing to move them to different versions\n",
  );
  expect(run.out).toContain("    opum add context\n");
  const owned = await setup(["--yes"], { latest, manager: { ok: false, kind: "yarn", detail: "/y" } });
  expect([owned.code, /(tasks|context)@/.test(owned.out), owned.err.includes("out of step")]).toEqual([6, false, true]);
});

test("--dry-run starts with its title, and Bun is installed with npm whatever owns Core", async () => {
  const bare = await setup(["--dry-run"]);
  expect(bare.out).toBe(screen(
    "Opum setup --dry-run: nothing is changed.",
    "",
    "Tracker was left out, because it needs Bun.",
    "  npm install -g --allow-scripts=bun bun",
    "  opum add tracker",
    "Setup would run:",
    "  npm install -g --ignore-scripts @opum-ai/tasks@1.0.2",
    "  npm install -g --ignore-scripts @opum-ai/context@1.0.2",
  ));
  const world: World = { manager: { ok: true, manager: "bun" }, bun: "1.2.0", terminal: true };
  const shown = await setup(["--dry-run"], world);
  expect(shown.out).toContain("  npm install -g --allow-scripts=bun bun\n  bun add -g");
  const run = await setup([], world);
  expect(run.managers).toEqual(["bun", "bun", "npm", "bun"]);
});

test("another tool's commands name exact versions, under the rules of opum add", async () => {
  const manager: ManagerDetection = { ok: false, kind: "pnpm", detail: "/p" };
  const run = await setup(["--yes"], { manager });
  expect(run.out).toContain("    pnpm add -g @opum-ai/tasks@1.0.2\n");
  expect(run.out).toContain(
    "Tracker was left out, because it needs Bun.\n  npm install -g --allow-scripts=bun bun\n  pnpm add -g @opum-ai/tracker@1.0.2\n",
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
  expect([offline.code, offline.lookups, offline.installs]).toEqual([6, ["@opum-ai/core", "@opum-ai/tasks"], []]);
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
    expect(stale.out).toContain(screen(
      "Claude Code couldn't update the Opum marketplace, so older versions may have been installed. To update later, run:",
      "  claude plugin marketplace update opum",
      "  claude plugin update opum-tasks@opum",
      "  claude plugin update opum-context@opum",
      "Codex couldn't update the Opum marketplace, so older versions may have been installed. To update later, run:",
      "  codex plugin marketplace upgrade opum",
      "Restart Claude Code and Codex to use the new plugins.",
    ));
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
    ended: { status: null, ending: "forced" },
    during: (_what, watch) => {
      watch?.onStillWorking?.();
      watch?.onFirstPress?.();
    },
  });
  expect([pressed.code, pressed.installs]).toEqual([130, ["@opum-ai/tasks@1.0.2"]]);
  expect(pressed.out).toContain(
    "Installing Opum Tasks ...            (still downloading) \nWaiting for npm to finish cleanly. This can take a few minutes. Press Ctrl-C again to stop at once.\n",
  );
  expect(pressed.out).toEndWith(screen(
    "Stopped.",
    "Installed: Opum Core 1.0.3.",
    "Opum Tasks may not start now. To repair it, run:",
    "  npm install -g --ignore-scripts @opum-ai/tasks@1.0.2",
    "To go on, run: opum setup",
  ));
  // npm got through although it was asked to stop: the product counts, and nothing new starts.
  const through = await setup(["--yes"], { installs: { [PACKAGES.tasks]: "stopped" }, ended: { status: 0, ending: "asked" }, agents: [CLAUDE] });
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
});
