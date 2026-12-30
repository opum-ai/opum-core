// The pure rules of the installer check (OCORE-89 review M1, M2, M4), run
// against made-up outputs of Claude Code and Codex. The rules live in
// scripts/installer-check/judge.mjs; the real agents are for the check itself,
// which needs the network and the machines of installer-check.yml.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  coreVersionAgrees,
  expectedChecks,
  isReleased,
  mainSkillLoaded,
  plainCommandRefused,
  pluginState,
  productVersionAgrees,
  ranAsExpected,
  skillFiles,
} from "../scripts/installer-check/judge.mjs";

const idField = (agent: "claude" | "codex") => (agent === "claude" ? "id" : "pluginId");
const entry = (agent: "claude" | "codex", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ installed: [{ [idField(agent)]: "opum-tasks@opum", version: "1.0.2", ...extra }] });

for (const agent of ["claude", "codex"] as const) {
  test(`${agent}: an installed and enabled plugin answers "installed"`, () => {
    assert.equal(pluginState(agent, entry(agent, { scope: "user", enabled: true }), "tasks"), "installed");
    assert.equal(pluginState(agent, entry(agent, { scope: "user" }), "tasks"), "installed");
    // The array shape, and a wrong plugin of the same marketplace.
    assert.equal(pluginState(agent, JSON.stringify([{ [idField(agent)]: "opum-tasks@opum" }]), "tasks"), "installed");
    assert.equal(pluginState(agent, entry(agent), "context"), "not installed");
  });

  test(`${agent}: a plugin that is not installed never answers "installed"`, () => {
    assert.equal(pluginState(agent, JSON.stringify({ installed: [] }), "tasks"), "not installed");
    assert.equal(pluginState(agent, entry(agent, { [idField(agent)]: "other@opum" }), "tasks"), "not installed");
    // The marketplace's plain list, which used to pass for an install.
    assert.equal(pluginState(agent, "opum-tasks@opum   not installed", "tasks"), "unreadable");
  });

  test(`${agent}: a disabled plugin answers "disabled", never "installed"`, () => {
    assert.equal(pluginState(agent, entry(agent, { enabled: false }), "tasks"), "disabled");
  });

  test(`${agent}: a project's or local plugin is not the user's`, () => {
    for (const scope of ["project", "local"])
      assert.equal(pluginState(agent, entry(agent, { scope }), "tasks"), "not installed");
  });

  test(`${agent}: an empty or unreadable answer never answers "installed"`, () => {
    for (const output of ["", "no json", JSON.stringify({ plugins: [] }), JSON.stringify({ installed: "?" })])
      assert.equal(pluginState(agent, output, "tasks"), "unreadable");
  });
}

test("Core's printed version must be exactly the expected one, as its first line", () => {
  assert.equal(coreVersionAgrees("1.0.3", "1.0.3\n"), true);
  assert.equal(coreVersionAgrees("1.0.3", "1.0.3\nmore lines"), true);
  assert.equal(coreVersionAgrees("1.0.3", "1.0.4\n1.0.3"), false);
  assert.equal(coreVersionAgrees("1.0.3", "1.0.2"), false);
  assert.equal(coreVersionAgrees("1.0.3", ""), false);
  assert.equal(coreVersionAgrees("1.0.3", "not a version"), false);
});

test("a product's printed answer must contain the published version, never empty", () => {
  assert.equal(productVersionAgrees("1.0.2", "1.0.2"), true);
  assert.equal(productVersionAgrees("1.0.2", "Opum Tasks 1.0.2\n"), true);
  assert.equal(productVersionAgrees("1.0.2", "2.0.0"), false);
  assert.equal(productVersionAgrees("1.0.2", ""), false);
});

test("with the settings Windows ships, a bare opum --version never prints the version", () => {
  const refused = "opum : File C:\\Users\\a\\prefix\\opum.ps1 cannot be loaded because running scripts is disabled on this system.\n";
  assert.equal(plainCommandRefused("1.0.3", refused), true);
  assert.equal(plainCommandRefused("1.0.3", ""), true);
  assert.equal(plainCommandRefused("1.0.3", "1.0.3\n"), false);
  assert.equal(plainCommandRefused("1.0.3", "Opum Core 1.0.3"), false);
});

test("the expected checks follow the scenario's shape: shells, products, agents", () => {
  assert.equal(expectedChecks("yes", { shells: 2, products: 2 }), 54);
  assert.equal(expectedChecks("yes", { shells: 1, products: 2 }), 32);
  assert.equal(expectedChecks("agents", { shells: 1, products: 2 }), 46);
  assert.equal(expectedChecks("stalled", { shells: 1, products: 2 }), 4);
  assert.equal(expectedChecks("update", { shells: 1, products: 2 }), 30);
  assert.equal(expectedChecks("update", { shells: 1, products: 2, npm12: true }), 32);
  assert.equal(expectedChecks("typed", { shells: 1, products: 2 }), 17);
  assert.equal(expectedChecks("tracker", { shells: 1, products: 2 }), 9);
  assert.equal(expectedChecks("bun", { shells: 1, products: 2 }), 15);
  assert.equal(expectedChecks("broken", { shells: 1, products: 2 }), 12);
  assert.equal(expectedChecks("site", { shells: 1, products: 2 }), 4);
  assert.equal(expectedChecks("settings", { shells: 2, products: 2, windows: true }), 9);
  assert.equal(expectedChecks("settings", { shells: 2, products: 2, windows: false }), 0);
  assert.equal(expectedChecks("no such scenario", { shells: 1, products: 2 }), 0);
});

test("a scenario with too few or too many checks is red", () => {
  assert.equal(ranAsExpected(4, 4), true);
  assert.equal(ranAsExpected(3, 4), false);
  assert.equal(ranAsExpected(5, 4), false);
});

test("the skills Codex says it loaded, with their files; no answer and no skill give none", () => {
  const listed = [
    "### Skill roots",
    "- `r0` = `C:\\Users\\a b\\.codex\\plugins\\cache\\opum\\opum-tasks\\1.0.2\\skills`",
    "- `r1` = `/home/a/.codex/skills`",
    "### Available skills",
    "- opum-tasks:tasks: Keep tasks (file: r0/tasks/SKILL.md)",
    "- opum-tasks:migrate-from-backlog: (file: r0/migrate-from-backlog/SKILL.md)",
    "- opum-context:context: Read docs (file: /elsewhere/context/SKILL.md)",
    "- own: A skill of the person (file: r1/own/SKILL.md)",
    "opum-tracker:tracker is only talked about here",
  ].join("\n");
  const found = skillFiles(JSON.stringify([{ role: "developer", content: [{ type: "input_text", text: listed }] }]));
  assert.deepEqual([...found.keys()], ["opum-tasks", "opum-context"]);
  assert.deepEqual(found.get("opum-tasks"), [
    "C:\\Users\\a b\\.codex\\plugins\\cache\\opum\\opum-tasks\\1.0.2\\skills/tasks/SKILL.md",
    "C:\\Users\\a b\\.codex\\plugins\\cache\\opum\\opum-tasks\\1.0.2\\skills/migrate-from-backlog/SKILL.md",
  ]);
  assert.deepEqual(found.get("opum-context"), ["/elsewhere/context/SKILL.md"]);
  assert.equal(skillFiles("Error: unknown command").size, 0);
  assert.equal(skillFiles("[]").size, 0);
});

test("only the main skill, from our plugin in this Codex home, counts as loaded", () => {
  const at = (rest: string) => `/h/.codex/plugins/cache/opum/${rest}`;
  const main = at("opum-tasks/1.0.2/skills/tasks/SKILL.md");
  const second = at("opum-tasks/1.0.2/skills/migrate-from-backlog/SKILL.md");
  assert.equal(mainSkillLoaded([second, main], "/h/.codex", "tasks"), true);
  assert.equal(mainSkillLoaded(["C:/Users/a b/.codex/plugins/cache/opum/opum-tasks/1.0.2/skills/tasks/SKILL.md"], "C:\\Users\\a b\\.codex", "tasks"), true);
  assert.equal(mainSkillLoaded([second], "/h/.codex", "tasks"), false);
  assert.equal(mainSkillLoaded([], "/h/.codex", "tasks"), false);
  // Another home, a personal skill, another marketplace.
  assert.equal(mainSkillLoaded([main], "/other/.codex", "tasks"), false);
  assert.equal(mainSkillLoaded(["/h/.agents/skills/tasks/SKILL.md"], "/h/.codex", "tasks"), false);
  assert.equal(mainSkillLoaded(["/h/.codex/plugins/cache/else/opum-tasks/1/skills/tasks/SKILL.md"], "/h/.codex", "tasks"), false);
});

test("only the approved fingerprint counts as the release (OCORE-103)", () => {
  assert.equal(isReleased("abc", "abc"), true);
  assert.equal(isReleased("abd", "abc"), false);
  assert.equal(isReleased("abc ", "abc"), false);
  // A release nobody wrote a fingerprint down for, and an answer that is empty.
  assert.equal(isReleased("abc", undefined), false);
  assert.equal(isReleased("", ""), false);
});
