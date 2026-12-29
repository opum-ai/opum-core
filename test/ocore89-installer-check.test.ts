// The pure rules of the installer check (OCORE-89 review M1, M2, M4), run
// against made-up outputs of Claude Code and Codex. The rules live in
// scripts/installer-check/judge.mjs; the real agents are for the check itself,
// which needs the network and the machines of installer-check.yml.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  coreVersionAgrees,
  expectedChecks,
  pluginState,
  productVersionAgrees,
  ranAsExpected,
} from "../scripts/installer-check/judge.mjs";

const idField = (agent: "claude" | "codex") => (agent === "claude" ? "id" : "pluginId");
const entry = (agent: "claude" | "codex", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ installed: [{ [idField(agent)]: "opum-tasks@opum", version: "1.0.2", ...extra }] });

for (const agent of ["claude", "codex"] as const) {
  test(`${agent}: an installed and enabled plugin answers "installed"`, () => {
    assert.equal(pluginState(agent, entry(agent, { scope: "user", enabled: true }), "opum-tasks"), "installed");
    assert.equal(pluginState(agent, entry(agent, { scope: "user" }), "opum-tasks"), "installed");
    // The array shape, and a wrong plugin of the same marketplace.
    assert.equal(pluginState(agent, JSON.stringify([{ [idField(agent)]: "opum-tasks@opum" }]), "opum-tasks"), "installed");
    assert.equal(pluginState(agent, entry(agent), "opum-context"), "not installed");
  });

  test(`${agent}: a plugin that is not installed never answers "installed"`, () => {
    assert.equal(pluginState(agent, JSON.stringify({ installed: [] }), "opum-tasks"), "not installed");
    assert.equal(pluginState(agent, entry(agent, { [idField(agent)]: "other@opum" }), "opum-tasks"), "not installed");
    // The marketplace's plain list, which used to pass for an install.
    assert.equal(pluginState(agent, "opum-tasks@opum   not installed", "opum-tasks"), "unreadable");
  });

  test(`${agent}: a disabled plugin answers "disabled", never "installed"`, () => {
    assert.equal(pluginState(agent, entry(agent, { enabled: false }), "opum-tasks"), "disabled");
  });

  test(`${agent}: a project's or local plugin is not the user's`, () => {
    for (const scope of ["project", "local"])
      assert.equal(pluginState(agent, entry(agent, { scope }), "opum-tasks"), "not installed");
  });

  test(`${agent}: an empty or unreadable answer never answers "installed"`, () => {
    for (const output of ["", "no json", JSON.stringify({ plugins: [] }), JSON.stringify({ installed: "?" })])
      assert.equal(pluginState(agent, output, "opum-tasks"), "unreadable");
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

test("the expected checks follow the scenario's shape: shells, products, agents", () => {
  assert.equal(expectedChecks("yes", { shells: 2, products: 2 }), 54);
  assert.equal(expectedChecks("yes", { shells: 1, products: 2 }), 32);
  assert.equal(expectedChecks("agents", { shells: 1, products: 2 }), 46);
  assert.equal(expectedChecks("stalled", { shells: 1, products: 2 }), 4);
  assert.equal(expectedChecks("update", { shells: 1, products: 2 }), 30);
  assert.equal(expectedChecks("typed", { shells: 1, products: 2 }), 17);
  assert.equal(expectedChecks("tracker", { shells: 1, products: 2 }), 9);
  assert.equal(expectedChecks("broken", { shells: 1, products: 2 }), 12);
  assert.equal(expectedChecks("site", { shells: 1, products: 2 }), 4);
  assert.equal(expectedChecks("no such scenario", { shells: 1, products: 2 }), 0);
});

test("a scenario with too few or too many checks is red", () => {
  assert.equal(ranAsExpected(4, 4), true);
  assert.equal(ranAsExpected(3, 4), false);
  assert.equal(ranAsExpected(5, 4), false);
});
