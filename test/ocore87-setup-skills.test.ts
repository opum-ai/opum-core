import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Start } from "../src/setup/agents.js";
import { createSkillReader, MARKETPLACE_URL, readSkillList } from "../src/setup/skills.js";
import type { SkillList } from "../src/setup/types.js";

const list = (...names: string[]) => JSON.stringify({ name: "opum", plugins: names.map((name) => ({ name })) });
const ALL = ["opum-tasks", "opum-context", "opum-tracker", "opum-lore", "opum-quest", "opum-output-styles", "two-agents"];
const entry = { text: "Find bugs", needs: "Python 3", agents: ["claude", "codex"], notes: { codex: "One skill" } };
const data = (skills: Record<string, unknown>, more: object = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    products: { "opum-tasks": { text: "Tasks", agents: ["claude"], notes: { codex: "Skills only." } } },
    skills,
    ...more,
  });
const good = { "two-agents": entry, "opum-output-styles": { text: "A style", agents: ["claude"] } };

function read(skills: Record<string, unknown>, names = ALL, codex = names, more: object = {}) {
  const result = readSkillList({ claude: list(...names), codex: list(...codex), data: data(skills, more) });
  if (result.kind !== "read") throw new Error(result.kind);
  return result;
}
const offered = (result: Extract<SkillList, { kind: "read" }>) =>
  result.skills.filter((skill) => !skill.held).map((skill) => `${skill.name}:${skill.agents.join("+")}`);

test("offers each skill where its entry and the agent's list name it", () => {
  const result = read(good);
  expect(offered(result)).toEqual(["opum-output-styles:claude", "two-agents:claude+codex"]);
  expect(result.skills[1]).toEqual({ name: "two-agents", text: "Find bugs", needs: "Python 3", agents: ["claude", "codex"], notes: { codex: "One skill" }, held: false });
  expect(result.withoutDetails).toEqual([]);
  expect(result.productNotes).toEqual({ tasks: { codex: "Skills only." } });
  expect(offered(read(good, ALL, ["opum-output-styles"]))).toEqual(["opum-output-styles:claude", "two-agents:claude"]);
});

test("a held skill is marked, not reported, whatever else its entry says", () => {
  const result = read({ ...good, "two-agents": { hold: { ref: "v1.0.0" } } });
  expect(offered(result)).toEqual(["opum-output-styles:claude"]);
  expect(result.skills[1]).toEqual({ name: "two-agents", text: "", needs: null, agents: [], notes: {}, held: true });
  expect(result.withoutDetails).toEqual([]);
  expect(read({ ...good, "two-agents": { ...entry, hold: false } }).skills[1]).toMatchObject({ text: "Find bugs", agents: ["claude", "codex"], held: true });
});

test("an unknown agent and unknown fields are passed over", () => {
  const skills = { ...good, "two-agents": { ...entry, agents: ["gemini", "codex"], later: true, notes: { gemini: 7 } } };
  expect(offered(read(skills, ALL, ALL, { later: 1 }))).toEqual(["opum-output-styles:claude", "two-agents:codex"]);
  const onlyUnknown = read({ ...good, "two-agents": { ...entry, agents: ["gemini"] } });
  expect(offered(onlyUnknown)).toEqual(["opum-output-styles:claude"]);
  expect(onlyUnknown.withoutDetails).toEqual([]);
});

for (const [what, wrong] of Object.entries({
  "no entry": undefined,
  "not an object": "text",
  "no text": { ...entry, text: undefined },
  "a long text": { ...entry, text: "x".repeat(61) },
  "an escape sequence": { ...entry, text: "a\u001b[2J" },
  "a direction override": { ...entry, needs: "a\u202e" },
  "a long need": { ...entry, needs: "x".repeat(61) },
  "no agents": { ...entry, agents: "claude" },
  "a long remark": { ...entry, notes: { claude: "x".repeat(81) } },
  "notes that are a list": { ...entry, notes: [] },
})) {
  test(`${what}: not offered, and named`, () => {
    const result = read({ ...good, "two-agents": wrong });
    expect(offered(result)).toEqual(["opum-output-styles:claude"]);
    expect(result.withoutDetails).toEqual(["two-agents"]);
  });
}

test("a name that could be an option or a command never gets through", () => {
  const bad = ["--force", "../x", "a;id", "a b", "A", "a\u001b[2J", "a".repeat(65)];
  const skills = Object.fromEntries(bad.map((name) => [name, entry]));
  const result = read({ ...good, ...skills }, [...ALL, ...bad]);
  expect(offered(result)).toEqual(["opum-output-styles:claude", "two-agents:claude+codex"]);
  expect(result.withoutDetails).toEqual([]);
});

test("unreadable and newer data", () => {
  const files = { claude: list(...ALL), codex: list(...ALL), data: data(good) };
  for (const change of [{ data: null }, { data: "{" }, { data: "[]" }, { claude: null }, { codex: "{}" },
    { data: JSON.stringify({ schemaVersion: "1", skills: good }) }, { data: JSON.stringify({ schemaVersion: 1 }) }])
    expect(readSkillList({ ...files, ...change }).kind).toBe("unreadable");
  expect(readSkillList({ ...files, data: JSON.stringify({ schemaVersion: 2 }) }).kind).toBe("core-too-old");
});

/** A stand-in for git: records its call and fills the folder it was given. */
function git(outcome: "done" | "failed" | "stopped", files: Record<string, string> = {}) {
  const calls: Array<readonly string[]> = [];
  const limits: object[] = [];
  const start: Start = async (command, args, limit) => {
    calls.push([command, ...args]);
    limits.push(limit);
    for (const [name, text] of Object.entries(files)) {
      const file = join(args.at(-1) as string, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    return { outcome, status: outcome === "done" ? 0 : 1, stdout: "", stderr: "", tries: 1, ending: outcome === "stopped" ? "asked" : "own" };
  };
  return { start, calls, limits };
}

test("reads a fresh shallow clone and removes it", async () => {
  const stand = git("done", { ".claude-plugin/marketplace.json": list(...ALL), ".agents/plugins/marketplace.json": list(...ALL), "installer.json": data(good) });
  const result = await createSkillReader({ packageRoot: "/", start: stand.start })();
  expect(result.kind).toBe("read");
  const folder = stand.calls[0]?.at(-1) as string;
  expect(stand.calls).toEqual([["git", "clone", "--quiet", "--depth", "1", "--", MARKETPLACE_URL, folder]]);
  expect(stand.limits).toEqual([{ timeoutMs: 15_000 }]);
  expect(existsSync(folder)).toBe(false);
});

test("a clone that fails or is stopped", async () => {
  expect(await createSkillReader({ packageRoot: "/", start: git("failed").start })()).toEqual({ kind: "unreadable" });
  expect(await createSkillReader({ packageRoot: "/", start: git("stopped").start })()).toEqual({ kind: "stopped" });
});

test.skipIf(process.platform === "win32")("never throws without a temporary folder", async () => {
  const before = process.env["TMPDIR"];
  process.env["TMPDIR"] = join(before ?? "/tmp", "opum-no-such-folder", "x");
  try {
    expect(tmpdir()).toBe(process.env["TMPDIR"]);
    expect(await createSkillReader({ packageRoot: "/", start: git("done").start })()).toEqual({ kind: "unreadable" });
  } finally {
    if (before === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = before;
  }
});

/** Windows and root remove a folder whatever its permissions. */
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a clone that can't be removed is left behind", async () => {
  let folder = "";
  const start: Start = async (_command, args) => {
    folder = args.at(-1) as string;
    mkdirSync(join(folder, "locked"));
    writeFileSync(join(folder, "locked", "file"), "");
    chmodSync(join(folder, "locked"), 0o500);
    return { outcome: "done", status: 0, stdout: "", stderr: "", tries: 1, ending: "own" };
  };
  expect(await createSkillReader({ packageRoot: "/", start })()).toEqual({ kind: "unreadable" });
  expect(existsSync(folder)).toBe(true);
  chmodSync(join(folder, "locked"), 0o700);
  rmSync(folder, { recursive: true, force: true });
});

test("a file that is too large or a link is not read", async () => {
  const plain = { ".claude-plugin/marketplace.json": list(...ALL), ".agents/plugins/marketplace.json": list(...ALL) };
  const read = async (fill: (file: string) => void) => {
    const stand = git("done", plain);
    const start: Start = async (command, args, limit) => {
      const result = await stand.start(command, args, limit);
      fill(join(args.at(-1) as string, "installer.json"));
      return result;
    };
    return (await createSkillReader({ packageRoot: "/", start })()).kind;
  };
  // Padding with spaces keeps the text readable, so only the size decides.
  expect(await read((file) => writeFileSync(file, data(good).padEnd(1 << 20)))).toBe("read");
  expect(await read((file) => writeFileSync(file, data(good).padEnd((1 << 20) + 1)))).toBe("unreadable");
  if (process.platform === "win32") return;
  const outside = mkdtempSync(join(tmpdir(), "opum-outside-"));
  writeFileSync(join(outside, "installer.json"), data(good));
  expect(await read((file) => symlinkSync(join(outside, "installer.json"), file))).toBe("unreadable");
  rmSync(outside, { recursive: true });
});

/** The marketplace's skills on 29 December 2026. Core learns them from there only. */
test("no skill of the marketplace is named in src/", () => {
  const names = [
    "diagram-skills", "housekeeping-skills", "opum-output-styles", "plain-english-styles",
    "proof-skills", "test-skills", "yaml-lsp",
  ];
  const source = join(__dirname, "..", "src");
  const files = readdirSync(source, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
  expect(files).toContain(join("setup", "skills.ts"));
  const named = files.flatMap((file) => {
    const text = readFileSync(join(source, file), "utf8");
    return names.filter((name) => text.includes(name)).map((name) => `${file}: ${name}`);
  });
  expect(named).toEqual([]);
});

test("the oldest version of an agent is digits and dots only, or nothing", () => {
  const oldest = (minVersions: unknown) => read(good, ALL, ALL, { minVersions }).oldest;
  expect(oldest({ claude: "2.1.288", codex: "0.138.0", cursor: "1.0.0" })).toEqual({ claude: "2.1.288", codex: "0.138.0" });
  for (const value of [undefined, "2.1.288", { claude: ">=2.1.0" }, { claude: "2.1" }, { claude: 2 }, { claude: `1.0.${"1".repeat(17)}` }])
    expect(oldest(value)).toEqual({});
});

test("the same Core with newer marketplace data offers other skills, agents, texts and needs", () => {
  const before = read(good).skills;
  const after = read(
    {
      "two-agents": { text: "Finds more bugs", needs: "Python 3.12", agents: ["codex"], notes: { codex: "Two skills" } },
      "new-skill": { text: "New", agents: ["claude"] },
    },
    [...ALL, "new-skill"],
  ).skills;
  const shown = (skills: typeof before) => skills.map(({ name, text, needs, agents, notes }) => [name, text, needs, agents, notes]);
  expect(shown(before)).toEqual([
    ["opum-output-styles", "A style", null, ["claude"], {}],
    ["two-agents", "Find bugs", "Python 3", ["claude", "codex"], { codex: "One skill" }],
  ]);
  expect(shown(after)).toEqual([
    ["new-skill", "New", null, ["claude"], {}],
    ["two-agents", "Finds more bugs", "Python 3.12", ["codex"], { codex: "Two skills" }],
  ]);
});
