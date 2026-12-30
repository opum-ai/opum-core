import { expect, test } from "bun:test";

import * as t from "../src/setup/texts.js";

// OCORE-88: no line that setup says of its own is wider than a plain terminal.

const help = { command: "brew install --cask a-rather-long-name-of-a-cask@latest" };
const PATH = "/Users/someone-with-a-long-name/Library/Application Support/npm global/lib/node_modules";
const BOTH = ["claude", "codex"] as const;
/** Every text that is made from values, with short ones, so that only its own words count. */
const MADE: Record<string, readonly string[]> = {
  agentFailed: [t.agentFailed("claude", 2)],
  agentNotFound: [t.agentNotFound("claude")],
  agentStep: [t.agentStep("claude", "x")],
  agentTooOld: [t.agentTooOld("claude", "2.1.400", "2.1.358"), t.agentTooOld("codex", "999.0.0", "0.180.0")],
  agentsLine: [t.agentsLine(["claude", "codex"], ["claude", "codex"]), t.agentsLine(["claude"], []), t.agentsLine(["claude"], ["claude", "codex"])],
  alreadyInstalled: [t.alreadyInstalled("tracker", "1.0.0")],
  alsoUpdated: [t.alsoUpdated("claude")],
  bunForceUnderStep: [t.bunForceUnderStep()],
  bunLeftOut: [t.bunLeftOut("linux")],
  bunQuestion: [t.bunQuestion(null), t.bunQuestion("1.0.0")],
  bunRefused: [t.bunRefused("linux")],
  cantInstallWith: [t.cantInstallWith("pnpm")],
  checked: [t.checked("Windows", "arm64", "24.14.10", "pnpm", "10.34.12", "2.51.10")],
  cleaned: [],
  codexPanes: [t.codexPanes(["tasks", "context"])],
  core: [t.core("1.0.3")],
  coreTooOldForSkills: [t.coreTooOldForSkills("npm", "linux")],
  dryRun: [t.dryRun([], [])],
  earlierCommands: [t.earlierCommands([{ command: "quest", version: "0.9.0" }], "linux")],
  found: [t.found([]), t.found([{ id: "claude", version: "2.1.358" }, { id: "codex", version: "0.180.0" }])],
  fromElsewhere: [t.fromElsewhere("context", PATH)],
  gitMissing: [t.gitMissing(help)],
  installed: [t.installed(["Tasks", "Context", "Tracker", "Bun", "6 skills in Claude Code"])],
  installedSoFar: [t.installedSoFar(["Opum Core 1.0.3", "Tasks", "Context", "Tracker", "Bun"])],
  installing: [t.installing("Opum Context")],
  managerFailed: [t.managerFailed("npm")],
  marketplacesUnread: [t.marketplacesUnread("claude")],
  mayNotStart: [t.mayNotStart("Opum Context", "opum add context")],
  missingList: [t.missingList("--skills")],
  newerCore: [t.newerCore("1.0.4", "1.0.3", "npm", "linux")],
  newerProduct: [t.newerProduct("context", "1.0.2", "1.0.3")],
  next: [t.next(["tasks", "context", "tracker"])],
  noAnswer: [t.noAnswer(3, 2)],
  noSuchName: [t.noSuchName("x")],
  noSuchNumber: [t.noSuchNumber("9")],
  nodeTooOld: [t.nodeTooOld("20.1.0", help)],
  notInstalled: [t.notInstalled("opum-context in Claude Code", t.marketplaceElsewhere), t.notInstalled("Opum Tracker", t.needsBun, "opum add tracker")],
  notOnPath: [t.notOnPath(PATH, "linux"), t.notOnPath(PATH, "win32")],
  npmCommand: [],
  npmNotWritable: [t.npmNotWritable(PATH, "linux"), t.npmNotWritable(PATH, "win32")],
  olderBunFirst: [t.olderBunFirst("1.3.14", "1.2.23", `${PATH}/bun`)],
  otherOpumFirst: [t.otherOpumFirst("1.0.3", "/old/bin/opum", "/old/bin")],
  otherTool: [t.otherTool("pnpm", "pnpm add -g", [])],
  pluginIn: [t.pluginIn("x", "claude")],
  pointsElsewhere: [t.pointsElsewhere("claude", true), t.pointsElsewhere("claude", false)],
  projectFolder: [t.projectFolder(PATH)],
  refreshFailed: [t.refreshFailed("claude", []), t.refreshFailed("codex", [])],
  repair: [t.repair("Opum Tasks")],
  refreshing: [t.refreshing("claude")],
  restart: [t.restart(BOTH)],
  skillCount: [t.skillCount(12, "claude")],
  skillForOneAgent: [t.skillForOneAgent("x", "claude", "codex")],
  skillHeld: [t.skillHeld("diagram-skills")],
  skillList: [
    t.skillList([
      { name: "housekeeping-skills", text: "Draws diagrams of many kinds from what you describe to it", needs: "Node 20 and Python 3.9", installed: true, only: "claude", notes: ["Codex asks you to review its two hooks"] },
    ]),
  ],
  skillsIn: [t.skillsIn(["diagram-skills", "housekeeping-skills", "proof-skills", "test-skills"], "claude")],
  stoppedAtQuestion: [t.stoppedAtQuestion("1.0.3")],
  stoppedBroken: [t.stoppedBroken([], "Opum Context", "")],
  stoppedWhileInstalling: [t.stoppedWhileInstalling([], "opum-context in Claude Code")],
  stillAt: [t.stillAt("Opum Context", "1.0.0", "1.0.2", "npm install -g --no-force @opum-ai/context@1.0.2")],
  unknownAgent: [t.unknownAgent("x")],
  unknownOption: [t.unknownOption("x")],
  unknownProduct: [t.unknownProduct("x")],
  unknownSkill: [t.unknownSkill("x".repeat(60), ["diagram-skills", "housekeeping-skills", "proof-skills", "test-skills"])],
  unsupportedArch: [t.unsupportedArch("ia32")],
  unsupportedSystem: [t.unsupportedSystem("FreeBSD")],
  waitingFor: (["npm", "bun"] as const).flatMap((tool) => (["win32", "linux"] as const).map((on) => t.waitingFor(tool, on))),
  withoutDetails: [t.withoutDetails(["diagram-skills", "housekeeping-skills"])],
};

/** Prose on an indented line, wider today. */
const INDENTED: readonly string[] = ["HELP", "notInstalled"];

/**
 * Lines that stay whole although they are wider: an indented line is one to copy, a path or an
 * address inside a sentence is not cut.
 */
const WHOLE = [/^ /, /(^| |")(\/|~\/|[A-Za-z]:\\)/, /https:\/\//];
const fits = (line: string): boolean => line.trimEnd().length <= 80 || WHOLE.some((kept) => kept.test(line));

function everyText(): [string, string][] {
  const fixed = Object.entries(t).filter(([name, value]) => typeof value !== "function" && name !== "BUN_INSTALL_ARGS");
  const made = Object.entries(t).filter(([name, value]) => typeof value === "function" && name !== "wrap");
  // A new text has to be added above, or it would not be looked at.
  expect(made.map(([name]) => name).sort()).toEqual(Object.keys(MADE).sort());
  return [
    ...fixed.flatMap(([name, value]) => (typeof value === "object" ? Object.values(value as object).map(String) : [String(value)]).map((text): [string, string] => [name, text])),
    ...Object.entries(MADE).flatMap(([name, texts]) => texts.map((text): [string, string] => [name, text])),
  ];
}

test("every text of setup is at most 80 wide, but for the lines that stay whole", () => {
  const all = everyText();
  const wide = all.flatMap(([name, text]) => t.wrap(text).split("\n").filter((line) => !fits(line)).map((line) => `${name}: ${line}`));
  expect([all.length > 60, wide]).toEqual([true, []]);
  // The exceptions that are prose: these indented lines are wider today.
  const indented = all.flatMap(([name, text]) =>
    t.wrap(text).split("\n").filter((line) => line.startsWith(" ") && line.length > 80 && !WHOLE.slice(1).some((kept) => kept.test(line))).map(() => name),
  );
  expect([...new Set(indented)].sort()).toEqual([...INDENTED]);
});

test("breaking changes no word: the lines joined again are the text", () => {
  const words = (text: string): string[] => text.split(/\s+/).filter((word) => word !== "");
  for (const [name, text] of everyText()) {
    expect([name, words(t.wrap(text))]).toEqual([name, words(text)]);
    expect([name, t.wrap(t.wrap(text))]).toEqual([name, t.wrap(text)]);
  }
  expect(t.wrap(t.bunQuestion("1.2.0"))).toEndWith("\nnow? [Y/n] ");
});

test("a command in a sentence keeps one piece, wherever the 80th column falls", () => {
  // A front of short words at every length 1..90 puts the break at every place around the command.
  for (let n = 1; n <= 90; n++) {
    const front = n % 2 === 0 ? `${"a ".repeat((n - 2) / 2)}ab` : `${"a ".repeat((n - 1) / 2)}a`;
    const sentences: ReadonlyArray<readonly [tail: string, ...pieces: string[]]> = [
      [" run: opum setup --yes", "opum setup --yes"],
      [" then run opum setup --yes again and look at it", "opum setup --yes"],
      [" then run opum setup again.", "opum setup"],
      [" then opum setup or opum update again", "opum setup", "opum update"],
    ];
    for (const [tail, ...pieces] of sentences) {
      const wrapped = t.wrap(`${front}${tail}`);
      for (const piece of pieces) expect(wrapped.split("\n").some((line) => line.includes(piece))).toBe(true);
    }
  }
});

test("no line that wrap breaks ends in the word opum", () => {
  for (const [name, text] of everyText()) {
    const unwrapped = text.split("\n").map((line) => line.trimEnd());
    for (const line of t.wrap(text).split("\n")) {
      const words = line.trimEnd().split(" ");
      if (words[words.length - 1] === "opum") expect(unwrapped).toContain(line.trimEnd());
    }
  }
});

test("NO_AGENT reads with opum setup whole on its line", () => {
  const [first = "", second = ""] = t.wrap(t.NO_AGENT).split("\n");
  const whole =
    (first.endsWith("Codex,") && second === "run: opum setup") || (first.endsWith("run:") && second === "opum setup");
  expect(whole).toBe(true);
});
