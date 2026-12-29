import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import ts from "typescript";

import type { AsyncStartResult } from "../src/launcher/start-program.js";
import { createAgents, programStarter, type Start } from "../src/setup/agents.js";
import type { AgentAction, AgentFound, AgentId } from "../src/setup/types.js";

const answer = (outcome: AsyncStartResult["outcome"], stdout = ""): AsyncStartResult => ({
  outcome,
  status: outcome === "done" ? 0 : 1,
  stdout,
  stderr: "",
  tries: 2,
  ending: outcome === "stopped" || outcome === "timed-out" ? "asked" : "own",
});

/** A stand-in for both agents: records each call; `fails` names calls that don't work. */
function stand(output: Record<string, string> = {}, fails: Record<string, AsyncStartResult["outcome"]> = {}) {
  const calls: string[] = [];
  const limits: Record<string, object> = {};
  const start: Start = async (command, args, limit) => {
    const call = [command, ...args].join(" ");
    calls.push(call);
    limits[call] = limit;
    return answer(fails[call] ?? "done", output[call] ?? (call.endsWith(MARKETS) ? "[]" : ""));
  };
  return { calls, limits, agents: createAgents({ packageRoot: "/", start }) };
}

const found = (id: AgentId): AgentFound => ({ id, path: id, version: null });
const MARKETS = "plugin marketplace list --json";
const ADD = "plugin marketplace add opum-ai/opum-marketplace";
const UPDATE = { claude: "plugin marketplace update opum", codex: "plugin marketplace upgrade opum" };
const marketplace: AgentAction = { kind: "marketplace" };
const plugin: AgentAction = { kind: "plugin", name: "a" };
const none = () => {};

const CLAUDE_OURS = [
  { name: "opum", source: "github", repo: "opum-ai/opum-marketplace" },
  { name: "opum", source: "git", url: "https://github.com/opum-ai/opum-marketplace.git" },
  { name: "opum", source: "git", url: "git@github.com:Opum-AI/opum-marketplace" },
];
const ELSEWHERE = [
  { name: "opum", source: "directory", path: "/x/opum-ai/opum-marketplace" },
  { name: "opum", source: "github", repo: "someone/opum-marketplace" },
  { name: "opum", source: "git", url: "https://example.com/opum-ai/opum-marketplace.git" },
  { name: "opum", marketplaceSource: { sourceType: "local", source: "/tmp/market" } },
];

test("reads where the marketplace named opum comes from", async () => {
  const read = async (id: AgentId, markets: string, plugins = "[]") => {
    const s = stand({ [`${id} ${MARKETS}`]: markets, [`${id} plugin list --json`]: plugins });
    const state = await s.agents.state(found(id));
    expect(Object.values(s.limits)).toEqual([{ timeoutMs: 60_000 }, { timeoutMs: 60_000 }]);
    return state !== null && "kind" in state ? null : state;
  };
  for (const entry of CLAUDE_OURS) expect((await read("claude", JSON.stringify([entry])))?.marketplace).toBe("added");
  for (const entry of ELSEWHERE) expect((await read("claude", JSON.stringify([entry])))?.marketplace).toBe("elsewhere");
  const codex = { marketplaces: [{ name: "opum", marketplaceSource: { sourceType: "git", source: "https://github.com/opum-ai/opum-marketplace.git" } }] };
  const installed = { installed: [{ pluginId: "a@opum" }, { pluginId: "b@other" }] };
  expect(await read("codex", JSON.stringify(codex), JSON.stringify(installed))).toEqual({ marketplace: "added", plugins: ["a"] });
  const claude = [{ id: "a@opum", scope: "user" }, { id: "b@opum", scope: "project" }, { id: "c@opum", scope: "local" }, { id: "d@builtin" }];
  expect(await read("claude", "[]", JSON.stringify(claude))).toEqual({ marketplace: "missing", plugins: ["a"] });
  expect(await read("claude", "[]", "no json")).toBeNull();
});

const LIST = "plugin list --json";
const DOWNLOAD = { timeoutMs: 180_000, retry: true };
const THERE = JSON.stringify([CLAUDE_OURS[0]]);

test("the marketplace action adds a missing one", async () => {
  for (const id of ["claude", "codex"] as const) {
    const s = stand({ [`${id} ${MARKETS}`]: "[]" });
    expect(await s.agents.run(found(id), marketplace, none)).toEqual({ kind: "done" });
    expect(s.calls).toEqual([`${id} ${MARKETS}`, `${id} ${ADD}`]);
    expect(s.limits[`${id} ${ADD}`]).toEqual(DOWNLOAD);
    expect(s.agents.command(id, marketplace)).toBe(`${id} ${ADD}`);
  }
});

test("it updates one that is there, with one short try", async () => {
  for (const id of ["claude", "codex"] as const) {
    const s = stand({ [`${id} ${MARKETS}`]: THERE });
    expect(await s.agents.run(found(id), marketplace, none)).toEqual({ kind: "done", alsoUpdated: false });
    expect(s.calls).toEqual([`${id} ${MARKETS}`, `${id} ${LIST}`, `${id} ${UPDATE[id]}`, `${id} ${LIST}`]);
    expect(s.limits[`${id} ${UPDATE[id]}`]).toEqual({ timeoutMs: 60_000 });
    expect(s.agents.command(id, marketplace)).toBe(`${id} ${UPDATE[id]}`);
  }
});

// OCORE-95: after a failed or timed-out add the list is read again; only a
// marketplace that now shows ours lets the plugin steps go on.
test("a failed add is checked against a second list: ours goes on, none stops", async () => {
  const run = async (second: string, fails: AsyncStartResult["outcome"]) => {
    const calls: string[] = [];
    let lists = 0;
    const start: Start = async (command, args) => {
      const call = [command, ...args].join(" ");
      calls.push(call);
      if (call === `claude ${MARKETS}`) return answer("done", lists++ === 0 ? "[]" : second);
      if (call === `claude ${ADD}`) return answer(fails);
      return answer("done");
    };
    const result = await createAgents({ packageRoot: "/", start }).run(found("claude"), marketplace, none);
    return { result, calls };
  };
  expect(await run(THERE, "failed")).toEqual({ result: { kind: "done" }, calls: [`claude ${MARKETS}`, `claude ${ADD}`, `claude ${MARKETS}`] });
  expect(await run("[]", "failed")).toEqual({ result: { kind: "no-marketplace", timedOut: false, tries: 2 }, calls: [`claude ${MARKETS}`, `claude ${ADD}`, `claude ${MARKETS}`] });
  expect(await run("[]", "timed-out")).toEqual({ result: { kind: "no-marketplace", timedOut: true, tries: 2 }, calls: [`claude ${MARKETS}`, `claude ${ADD}`, `claude ${MARKETS}`] });
  // A failed UPDATE of a marketplace that is ours stays as it was.
  const s = stand({ [`claude ${MARKETS}`]: THERE, [`claude ${LIST}`]: "[]" }, { [`claude ${UPDATE.claude}`]: "failed" });
  expect(await s.agents.run(found("claude"), marketplace, none)).toEqual({ kind: "failed", tries: 2 });
  expect(s.calls).toEqual([`claude ${MARKETS}`, `claude ${LIST}`, `claude ${UPDATE.claude}`]);
});

test("says so only when an installed opum plugin changed its version", async () => {
  const listed = (...plugins: Array<[string, string]>) =>
    JSON.stringify({ installed: plugins.map(([pluginId, version]) => ({ pluginId, version })) });
  const update = async (before: string, after: string, fails: Record<string, AsyncStartResult["outcome"]> = {}) => {
    let lists = 0;
    const start: Start = async (command, args) => {
      const call = args.join(" ");
      if (call === MARKETS) return answer("done", THERE);
      if (call === LIST) return answer("done", lists++ === 0 ? before : after);
      return answer(fails[command] ?? "done");
    };
    return createAgents({ packageRoot: "/", start }).run(found("codex"), marketplace, none);
  };
  const old = listed(["a@opum", "1"], ["b@other", "1"]);
  expect(await update(old, listed(["a@opum", "2"], ["b@other", "1"]))).toEqual({ kind: "done", alsoUpdated: true });
  for (const after of [old, listed(["a@opum", "1"], ["b@other", "2"]), listed(["a@opum", "1"], ["c@opum", "1"]), listed(), "no json"])
    expect(await update(old, after)).toEqual({ kind: "done", alsoUpdated: false });
  expect(await update("no json", old)).toEqual({ kind: "done", alsoUpdated: false });
  expect(await update(old, old, { codex: "failed" })).toEqual({ kind: "failed", tries: 2 });
  expect(await update(old, old, { codex: "timed-out" })).toEqual({ kind: "timed-out", tries: 2 });
});

test("an agent whose marketplaces can't be listed is left alone", async () => {
  const unread: Array<[Record<string, string>, Record<string, AsyncStartResult["outcome"]>]> = [
    [{}, { failed: "failed" }],
    [{}, { late: "timed-out" }],
    [{ text: "opum  https://example.com/x.git" }, {}],
    [{ text: '{"other": []}' }, {}],
    [{ text: '["opum"]' }, {}],
    [{ text: '[{"url": "https://example.com/x.git"}]' }, {}],
  ];
  for (const id of ["claude", "codex"] as const)
    for (const [output, fails] of unread) {
      const at = `${id} ${MARKETS}`;
      const [outcome] = Object.values(fails);
      const s = stand({ [at]: output["text"] ?? "[]" }, outcome === undefined ? {} : { [at]: outcome });
      expect(await s.agents.state(found(id))).toEqual({ marketplace: "unreadable", plugins: [] });
      expect(await s.agents.run(found(id), marketplace, none)).toEqual({ kind: "unreadable" });
      expect(await s.agents.run(found(id), plugin, none)).toEqual({ kind: "unreadable" });
      expect(s.calls.every((call) => call === at)).toBe(true);
    }
});

test("a plugin asked for first still reads the marketplaces", async () => {
  const s = stand({ [`claude ${MARKETS}`]: JSON.stringify([ELSEWHERE[1]]) });
  expect(await s.agents.run(found("claude"), plugin, none)).toEqual({ kind: "elsewhere" });
  expect(s.calls).toEqual([`claude ${MARKETS}`]);
});

test("only names a plugin may have come back as installed", async () => {
  const ids = ["a@opum", "\u001b[2Jx@opum", "--help@opum", "A@opum", `${"a".repeat(65)}@opum`, "b c@opum"];
  const s = stand({ "claude plugin list --json": JSON.stringify(ids.map((id) => ({ id }))) });
  expect(await s.agents.state(found("claude"))).toEqual({ marketplace: "missing", plugins: ["a"] });
});

test("a launch that is refused is a failure and starts nothing", async () => {
  // A .cmd file that names no program, in a folder with &: Core won't start it on Windows.
  const top = mkdtempSync(join(tmpdir(), "opum-refused-"));
  mkdirSync(join(top, "a&b"));
  const path = join(top, "a&b", "claude.cmd");
  writeFileSync(path, "");
  const result = await programStarter({ packageRoot: top, env: { platform: "win32" } })(path, ["--version"], { timeoutMs: 1_000 });
  expect(result).toMatchObject({ outcome: "failed", tries: 0 });
  expect(result.error).toContain("&");
  rmSync(top, { recursive: true });
});

test("installs a plugin with a limit and a second try, and says how it ended", async () => {
  const s = stand({}, { "claude plugin install b@opum": "failed", "codex plugin add b@opum": "timed-out" });
  expect(await s.agents.run(found("claude"), plugin, none)).toEqual({ kind: "done" });
  expect(await s.agents.run(found("codex"), plugin, none)).toEqual({ kind: "done" });
  expect(s.calls).toEqual([`claude ${MARKETS}`, "claude plugin install a@opum", `codex ${MARKETS}`, "codex plugin add a@opum"]);
  expect(s.limits["codex plugin add a@opum"]).toEqual({ timeoutMs: 180_000, retry: true });
  expect(await s.agents.run(found("claude"), { kind: "plugin", name: "b" }, none)).toEqual({ kind: "failed", tries: 2 });
  expect(await s.agents.run(found("codex"), { kind: "plugin", name: "b" }, none)).toEqual({ kind: "timed-out", tries: 2 });
  expect(s.agents.command("codex", plugin)).toBe("codex plugin add a@opum");
});

test("says once that a plugin is slow, and nothing for a quick one", async () => {
  const slow = async (took: number, after: number) => {
    let said = 0;
    const start: Start = () => new Promise((later) => setTimeout(() => later(answer("done")), took));
    await createAgents({ packageRoot: "/", start, slowAfterMs: after }).run(found("claude"), plugin, () => said++);
    await new Promise((later) => setTimeout(later, 60));
    return said;
  };
  expect(await slow(50, 5)).toBe(1);
  expect(await slow(1, 40)).toBe(0);
});

test("nothing is changed for a marketplace that is someone else's", async () => {
  const s = stand({ [`claude ${MARKETS}`]: JSON.stringify([ELSEWHERE[1]]) });
  expect(await s.agents.run(found("claude"), marketplace, none)).toEqual({ kind: "elsewhere" });
  expect(await s.agents.run(found("claude"), plugin, none)).toEqual({ kind: "elsewhere" });
  expect(s.calls).toEqual([`claude ${MARKETS}`]);
});

test("a stop is told apart from a failure", async () => {
  const s = stand({}, { "claude plugin install a@opum": "stopped", [`claude ${MARKETS}`]: "stopped" });
  expect(await s.agents.run(found("claude"), plugin, none)).toEqual({ kind: "stopped" });
  expect(await s.agents.run(found("claude"), marketplace, none)).toEqual({ kind: "stopped" });
  expect(await s.agents.state(found("claude"))).toEqual({ kind: "stopped" });
});

test("a stop is never read as a list that can't be read", async () => {
  // The stop comes at the marketplace list, at the plugin list and at the update.
  for (const at of [`claude ${MARKETS}`, "claude plugin list --json", `claude ${UPDATE.claude}`]) {
    const s = stand({ [`claude ${MARKETS}`]: THERE }, { [at]: "stopped" });
    expect(await s.agents.run(found("claude"), marketplace, none)).toEqual({ kind: "stopped" });
    expect(s.calls.at(-1)).toBe(at);
    if (at !== `claude ${UPDATE.claude}`) expect(await s.agents.state(found("claude"))).toEqual({ kind: "stopped" });
  }
});

/** A file called `claude` is found on POSIX only; the stand-in start never runs it. */
test.skipIf(process.platform === "win32")("a stop while asking for a version ends the search", async () => {
  const bin = mkdtempSync(join(tmpdir(), "opum-find-"));
  for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), "", { mode: 0o755 });
  const calls: string[] = [];
  const agents = createAgents({
    packageRoot: "/",
    env: { path: bin },
    start: async (command) => {
      calls.push(command);
      return answer("stopped");
    },
  });
  expect(await agents.find()).toEqual({ kind: "stopped" });
  expect(calls).toEqual([join(bin, "claude")]);
  rmSync(bin, { recursive: true });
});

/** For every run with an empty home: ssh would still find the operator's key, and git their settings. */
const NO_SSH = { GIT_SSH_COMMAND: "false", GIT_CONFIG_GLOBAL: "/dev/null" };

/** The real starter, under `node` as Core runs, against stand-in programs on PATH. */
const posixTest = test.skipIf(process.platform === "win32");
const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-agents-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

posixTest("finds both agents and git on PATH and runs them in Core's folder", () => {
  const source = join(__dirname, "..", "src");
  for (const file of readdirSync(source, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"))) {
    const out = join(base, "dist", file.replace(/\.ts$/, ".js"));
    mkdirSync(dirname(out), { recursive: true });
    const options = { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } };
    writeFileSync(out, ts.transpileModule(readFileSync(join(source, file), "utf8"), options).outputText);
  }
  const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
  for (const folder of ["bin", "work", "core", "home"]) mkdirSync(join(base, folder));
  const standIn = `#!${node}
const fs = require("node:fs");
const name = require("node:path").basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(base, "calls"))}, JSON.stringify([name, process.cwd(), ...args]) + "\\n");
if (args.includes("--json")) console.log("[]");
if (args[0] === "--version") console.log(name + " 1.2.3 (stand-in)");
`;
  for (const name of ["claude", "codex", "git"]) {
    writeFileSync(join(base, "bin", name), standIn);
    chmodSync(join(base, "bin", name), 0o755);
  }
  writeFileSync(join(base, "driver.js"), `
const { createAgents } = require("./dist/setup/agents.js");
const { createSkillReader } = require("./dist/setup/skills.js");
const env = { startFolder: ${JSON.stringify(join(base, "work"))}, home: ${JSON.stringify(join(base, "home"))}, packageRoot: ${JSON.stringify(join(base, "core"))} };
(async () => {
  const options = { packageRoot: env.packageRoot, env };
  const agents = createAgents(options);
  const found = await agents.find();
  for (const agent of found.agents) {
    await agents.run(agent, { kind: "marketplace" }, () => {});
    await agents.run(agent, { kind: "plugin", name: "a" }, () => {});
  }
  console.log(JSON.stringify({ found, skills: await createSkillReader(options)() }));
})();
`);
  const run = spawnSync(node, [join(base, "driver.js")], {
    encoding: "utf8",
    env: { PATH: [join(base, "bin"), dirname(node)].join(delimiter), HOME: join(base, "home"), TMPDIR: base, ...NO_SSH },
  });
  expect(run.stderr).toBe("");
  const out = JSON.parse(run.stdout);
  expect(out.found).toEqual({
    kind: "found",
    agents: ["claude", "codex"].map((id) => ({ id, path: join(base, "bin", id), version: "1.2.3" })),
  });
  expect(out.skills).toEqual({ kind: "unreadable" });
  const calls = readFileSync(join(base, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  expect(calls.every(([, cwd]) => cwd === join(base, "core"))).toBe(true);
  expect(calls.filter(([name]) => name === "claude").map((c) => c.slice(2).join(" "))).toEqual([
    "--version", MARKETS, ADD, "plugin install a@opum",
  ]);
  expect(calls.filter(([name]) => name === "git").length).toBe(1);
});

/**
 * The real stop: the stand-in program sends Ctrl-C's signal to Core while
 * startProgramAsync waits for it. Uses the files transpiled by the test above.
 */
posixTest("state and the skill reader say stopped when the real starter does", () => {
  const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
  const bin = join(base, "stopping");
  mkdirSync(bin);
  for (const name of ["claude", "git"]) {
    writeFileSync(join(bin, name), `#!${node}\nprocess.kill(process.ppid, "SIGINT");\nsetInterval(() => {}, 1000);\n`);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(base, "stop.js"), `
const { createAgents } = require("./dist/setup/agents.js");
const { createSkillReader } = require("./dist/setup/skills.js");
const env = { startFolder: ${JSON.stringify(join(base, "work"))}, home: ${JSON.stringify(join(base, "home"))}, packageRoot: ${JSON.stringify(join(base, "core"))} };
(async () => {
  const options = { packageRoot: env.packageRoot, env };
  const agent = { id: "claude", path: ${JSON.stringify(join(bin, "claude"))}, version: null };
  const state = await createAgents(options).state(agent);
  console.log(JSON.stringify({ state, skills: await createSkillReader(options)() }));
})();
`);
  const run = spawnSync(node, [join(base, "stop.js")], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: [bin, dirname(node)].join(delimiter), HOME: join(base, "home"), TMPDIR: base, ...NO_SSH },
  });
  expect(run.stderr).toBe("");
  expect(JSON.parse(run.stdout)).toEqual({ state: { kind: "stopped" }, skills: { kind: "stopped" } });
});
