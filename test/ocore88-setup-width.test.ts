import { expect, test } from "bun:test";

import * as t from "../src/setup/texts.js";

// OCORE-88: no line that setup says of its own is wider than a plain terminal.

const help = { command: "", text: "" };
/** Every text that is made from values, with short ones, so that only its own words count. */
const MADE: Record<string, readonly string[]> = {
  agentFailed: [t.agentFailed("claude", 2)],
  agentNotFound: [t.agentNotFound("claude")],
  agentStep: [t.agentStep("claude", "x")],
  alreadyInstalled: [t.alreadyInstalled("tracker", "1.0.0")],
  alsoUpdated: [t.alsoUpdated("claude")],
  bunLeftOut: [t.bunLeftOut("linux")],
  bunQuestion: [t.bunQuestion(null), t.bunQuestion("1.0.0")],
  bunRefused: [t.bunRefused("linux")],
  cantInstallWith: [t.cantInstallWith("pnpm")],
  checked: [t.checked("Windows", "arm64", "24.4.0", "npm", "11.21.3", "2.51.0")],
  cleaned: [],
  codexPanes: [t.codexPanes(["tasks", "context"])],
  core: [t.core("1.0.3")],
  coreTooOldForSkills: [t.coreTooOldForSkills("npm", "linux")],
  dryRun: [t.dryRun([], [])],
  earlierCommands: [t.earlierCommands([{ command: "quest", version: "0.9.0" }], "linux")],
  found: [t.found([]), t.found([{ id: "claude", version: "2.1.358" }, { id: "codex", version: "0.180.0" }])],
  fromElsewhere: [t.fromElsewhere("context", "")],
  gitMissing: [t.gitMissing(help)],
  installed: [t.installed([])],
  installedSoFar: [t.installedSoFar([])],
  installing: [t.installing("Opum Context")],
  managerFailed: [t.managerFailed("npm")],
  marketplacesUnread: [t.marketplacesUnread("claude")],
  missingList: [t.missingList("--skills")],
  newerCore: [t.newerCore("1.0.4", "1.0.3", "npm", "linux")],
  newerProduct: [t.newerProduct("context", "1.0.2", "1.0.3")],
  next: [t.next(["tasks", "context", "tracker"])],
  noAnswer: [t.noAnswer(3, 2)],
  noSuchName: [t.noSuchName("x")],
  noSuchNumber: [t.noSuchNumber("9")],
  nodeTooOld: [t.nodeTooOld("20.1.0", help)],
  notInstalled: [t.notInstalled("x", "y")],
  notOnPath: [t.notOnPath("", "linux")],
  npmCommand: [],
  npmNotWritable: [t.npmNotWritable("", "linux")],
  olderBunFirst: [t.olderBunFirst("1.3.14", "1.2.0", "")],
  otherTool: [t.otherTool("pnpm", "pnpm add -g", [])],
  pluginIn: [t.pluginIn("x", "claude")],
  pointsElsewhere: [t.pointsElsewhere("claude", true), t.pointsElsewhere("claude", false)],
  projectFolder: [t.projectFolder("")],
  refreshFailed: [t.refreshFailed("claude", []), t.refreshFailed("codex", [])],
  refreshing: [t.refreshing("claude")],
  restart: [t.restart(["claude", "codex"])],
  skillCount: [t.skillCount(12, "claude")],
  skillForOneAgent: [t.skillForOneAgent("x", "claude", "codex")],
  skillHeld: [t.skillHeld("x")],
  skillList: [t.skillList([])],
  skillsIn: [t.skillsIn(["x"], "claude")],
  stoppedAtQuestion: [t.stoppedAtQuestion("1.0.3")],
  stoppedBroken: [t.stoppedBroken([], "Opum Context", "")],
  stoppedWhileInstalling: [t.stoppedWhileInstalling([], "opum-context in Claude Code")],
  unknownAgent: [t.unknownAgent("x")],
  unknownOption: [t.unknownOption("x")],
  unknownProduct: [t.unknownProduct("x")],
  unknownSkill: [t.unknownSkill("x", [])],
  unsupportedArch: [t.unsupportedArch("ia32")],
  unsupportedSystem: [t.unsupportedSystem("FreeBSD")],
  waitingFor: (["npm", "bun"] as const).flatMap((tool) => (["win32", "linux"] as const).map((on) => t.waitingFor(tool, on))),
  withoutDetails: [t.withoutDetails(["a"])],
};

/** Lines that are a command or an address, by how they begin after their indent. */
const COMMAND_OR_ADDRESS = /^(npm|bun|pnpm|opum|claude|codex|curl|sudo|brew|xcode-select)\b|https:\/\//;

/** Wider today, in words that are decided: whether they are wrapped is open. */
const OPEN: readonly string[] = [
  "ALPINE",
  "BUN_WITHOUT_NPM",
  "HELP",
  "NO_AGENT",
  "SKILLS_UNREADABLE",
  "bunQuestion",
  "coreTooOldForSkills",
  "marketplaceElsewhere",
  "marketplacesUnread",
  "olderBunFirst",
  "otherTool",
  "pointsElsewhere",
  "refreshFailed",
  "withoutDetails",
];

test("no line of setup's own words is wider than 80 columns", () => {
  const fixed = Object.entries(t).filter(([, value]) => typeof value !== "function");
  const made = Object.entries(t).filter(([, value]) => typeof value === "function");
  // A new text has to be added above, or it would not be looked at.
  expect(made.map(([name]) => name).sort()).toEqual(Object.keys(MADE).sort());
  const all: [string, string][] = [
    ...fixed.flatMap(([name, value]) => (typeof value === "string" ? [value] : Object.values(value as object).map(String)).map((text): [string, string] => [name, text])),
    ...Object.entries(MADE).flatMap(([name, texts]) => texts.map((text): [string, string] => [name, text])),
  ];
  const wide = all.flatMap(([name, text]) =>
    text.split("\n").some((line) => [...line].length > 80 && !COMMAND_OR_ADDRESS.test(line.trim())) ? [name] : [],
  );
  expect([all.length > 60, [...new Set(wide)].sort()]).toEqual([true, [...OPEN].sort()]);
});
