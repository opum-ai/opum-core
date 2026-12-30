import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CliIo, LauncherDeps } from "../src/cli.js";
import { runUpdate } from "../src/cli.js";
import type { InstallerDeps, WaitingDeps } from "../src/installer/install.js";
import { hasOpumCommand, opumCmdInManagerFolder, watchOpum } from "../src/installer/powershell.js";
import * as t from "../src/setup/texts.js";

// OCORE-93: the one watcher for setup and update, and the rule that recognises a
// printed `opum` command. Made-up lookups, not a real Windows.

// Every text that prints an `opum` command for the person — in texts.ts, run.ts
// and the update of install.ts — found by the rule, exactly as the streams see
// them (after texts.wrap).
const FOUND: readonly string[] = [
  t.newerProduct("tasks", "1.0.2", "1.0.3"), // "To update, run: opum update"
  t.next(["tasks", "context"]), // "opum tasks init", "opum context init"
  t.NO_AGENT, // "run: opum setup"
  t.BUN_WITHOUT_NPM, // "opum add tracker"
  t.olderBunFirst("1.3.14", "1.2.0", "/old/bin/bun"), // "run: opum tracker"
  t.bunRefused("linux"), // "opum add tracker"
  t.bunLeftOut("linux"), // "opum add tracker"
  t.earlierCommands([{ command: "quest", version: "0.15.1" }], "linux"), // "opum tasks migrate", "opum context migrate"
  t.SKILLS_UNREADABLE, // "run: opum setup"
  t.marketplacesUnread("claude"), // "then run opum setup again."
  t.notInstalled("Opum Tasks", t.agentFailed("claude", 2), "opum add tasks"),
  t.notInstalled("Opum Tasks", t.versionRefused, "opum setup"),
  t.notInstalled("skill", t.skillsUnread, "opum setup --skills both"),
  t.stoppedAtQuestion("1.0.3"), // "run: opum setup"
  t.stoppedWhileInstalling(["Opum Core 1.0.3"], null), // "run: opum setup"
  t.stoppedBroken(["Opum Core 1.0.3"], "Opum Tasks", "npm install -g x"), // "run: opum setup"
  t.NO_TERMINAL, // "Run: opum setup --yes"
  "To go on, run: opum update\n", // GO_ON in install.ts
  "opum: Opum Context and Opum Tasks: npm ended with an error. To try again:\n    opum update\n", // updateFailed
  "Check your connection, then run opum update again.\n", // install.ts, an unread pair target
  "opum: no Core-known modules are installed, but the old package @opum-ai/lore is installed (version 0.15.1). Run `opum add context` to install its successor @opum-ai/context.\n",
];

test.each(FOUND.map((text) => [text]))("the rule finds the opum command: %#", (text) => {
  expect(hasOpumCommand(t.wrap(text))).toBe(true);
});

// A line break inside the command is allowed, so a fold of texts.wrap can never hide one.
test("the rule allows a line break between run and the command", () => {
  expect(hasOpumCommand("To go on,\nrun:\nopum setup\n")).toBe(true);
});

// The texts that only name `opum` as a word, a marketplace or the help: rightly left out.
const LEFT_OUT: readonly string[] = [
  t.TITLE, // "Opum setup"
  t.alreadyInstalled("tasks", "1.0.2"), // "Opum Tasks 1.0.2 is already installed."
  t.HELP, // "Usage: opum setup [options]"
  t.unknownOption("--product"), // "Run opum setup --help."
  t.missingList("--skills"), // "Run opum setup --help."
  t.pointsElsewhere("claude", true), // "The marketplace named opum in ..."
  t.marketplaceElsewhere, // "a marketplace named opum that points ..."
  t.notOnPath("/f", "linux"), // "The command opum isn't on your PATH yet."
  t.otherOpumFirst("1.0.3", "/old/opum", "/g/bin"), // "another opum first"
  t.refreshFailed("claude", ["opum-tasks"]), // "claude plugin ... update opum"
  t.coreTooOldForSkills("npm", "linux"), // "run: npm install -g ..."
  t.newerCore("1.0.4", "1.0.3", "npm", "linux"), // "  npm install -g @opum-ai/core@latest"
  t.waitingFor("npm", "win32"),
  t.dryRun(["npm install -g @opum-ai/tasks@1.0.2"], []), // "Setup would run:"
  "opum: opum add and opum update work with npm and bun, but this opum was installed with pnpm. Nothing was changed. Use pnpm add -g to install @opum-ai/context and @opum-ai/tasks both at the same new version with pnpm.\n", // managerRefusalText
  "To use Opum Context in Claude Code, run (skip this if the plugin is already installed):\nclaude plugin marketplace add opum-ai/opum-marketplace\nclaude plugin install opum-context@opum\n", // printPluginCommands
  "Opum Core 1.0.4 is out, and you have 1.0.3. opum update doesn't update Core itself. Run:\n  npm install -g --no-force @opum-ai/core@latest\n", // coreBehind
];

test.each(LEFT_OUT.map((text) => [text]))("the rule leaves out: %#", (text) => {
  expect(hasOpumCommand(t.wrap(text))).toBe(false);
});

test("the watcher prints once, at the end, on the stream of the last command, win32 only", () => {
  let out = "";
  let err = "";
  const watched = watchOpum(
    { stdout: { write: (chunk: string) => void (out += chunk) }, stderr: { write: (chunk: string) => void (err += chunk) } },
    "win32",
    () => true,
  );
  watched.stdout.write("To go on, run: opum setup");
  watched.stderr.write("\n");
  watched.end();
  watched.end();
  expect(out).toBe(`To go on, run: opum setup\n${t.POWERSHELL}\n`);
  expect(err).toBe("\n");
  expect(out.split(t.POWERSHELL)).toHaveLength(2);
});

test("the watcher sees a command split across writes, and prints nothing off win32", () => {
  let out = "";
  const watched = watchOpum(
    { stdout: { write: (chunk: string) => void (out += chunk) }, stderr: { write: () => {} } },
    "win32",
    () => true,
  );
  watched.stdout.write("To go on, run: ");
  watched.stdout.write("opum\nsetup\n");
  watched.end();
  expect(out).toBe(`To go on, run: opum\nsetup\n\n${t.POWERSHELL}\n`);
  let there = "";
  const darwin = watchOpum(
    { stdout: { write: (chunk: string) => void (there += chunk) }, stderr: { write: () => {} } },
    "darwin",
    () => true,
  );
  darwin.stdout.write("To go on, run: opum setup\n");
  darwin.end();
  expect(there).toBe("To go on, run: opum setup\n");
});

test("a command far from the end of one long write is still seen", () => {
  let out = "";
  const watched = watchOpum(
    { stdout: { write: (chunk: string) => void (out += chunk) }, stderr: { write: () => {} } },
    "win32",
    () => true,
  );
  const long = `${"x".repeat(2000)}\n  opum add tasks\n${"y".repeat(2000)}\n`;
  watched.stdout.write(long);
  watched.end();
  expect(out).toBe(`${long}\n${t.POWERSHELL}\n`);
});

test("the installed-opum lookup runs only when a command was seen on win32", () => {
  let asked = 0;
  const watched = watchOpum(
    { stdout: { write: (_chunk: string) => {} }, stderr: { write: (_chunk: string) => {} } },
    "win32",
    () => {
      asked += 1;
      return true;
    },
  );
  watched.stdout.write("nothing to run here\n");
  watched.end();
  expect(asked).toBe(0);
});

test("opumCmdInManagerFolder: opum.cmd in the npm folder is found; Bun's folder and Volta give no", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore93-folder-"));
  try {
    writeFileSync(join(dir, "opum.cmd"), "");
    const npm = { detect: () => ({ ok: true, manager: "npm" as const }), globalRoot: () => join(dir, "npm") };
    expect(opumCmdInManagerFolder(npm as unknown as InstallerDeps, "win32")).toBe(true);
    const bun = { detect: () => ({ ok: true, manager: "bun" as const }), globalRoot: () => join(dir, "npm") };
    expect(opumCmdInManagerFolder(bun as unknown as InstallerDeps, "win32")).toBe(false);
    const volta = { detect: () => ({ ok: false, kind: "volta" as const, detail: "/v" }), globalRoot: () => join(dir, "npm") };
    expect(opumCmdInManagerFolder(volta as unknown as InstallerDeps, "win32")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// OCORE-93: `opum update` with made-up lookups.
const GO_ON = "To go on, run: opum update\n";

async function update(pairs: boolean, isOpumCmd: () => boolean, platform: NodeJS.Platform = "win32") {
  let out = "";
  let err = "";
  const io: CliIo = {
    stdout: { write: (chunk: string) => void (out += chunk) },
    stderr: { write: (chunk: string) => void (err += chunk) },
  };
  const launcher: LauncherDeps = {
    resolve: () => null,
    detect: () => null,
    list: () => [],
    run: () => ({ status: 0, signal: null }),
    rethrowSignal: () => 1,
  };
  const installer: InstallerDeps & WaitingDeps = {
    platform,
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/g/lib/node_modules",
    installedVersion: (_manager, name) => (pairs && name !== "@opum-ai/core" ? "1.0.2" : null),
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
    versionInfo: () => ({ version: "1.0.2", deprecated: false }),
    run: () => ({ status: 0, stdout: "", stderr: "", error: undefined }),
    prepare: () => async () => ({ outcome: "stopped", status: null, stdout: "", stderr: "", ending: "own", tries: 1 }),
    answers: () => false,
  };
  const code = await runUpdate([], io, launcher, installer, isOpumCmd);
  return { code, out, err };
}

test("update on win32: after 'To go on, run: opum update' the line, once, exit code unchanged", async () => {
  const run = await update(true, () => true);
  expect(run.code).toBe(130);
  expect(run.out).toBe("");
  expect(run.err).toEndWith(`${GO_ON}\n${t.POWERSHELL}\n`);
  expect(run.err.split(t.POWERSHELL)).toHaveLength(2);
});

test("update on win32 that prints no opum command: no line", async () => {
  const run = await update(false, () => true);
  expect([run.code, run.out, run.err]).toEqual([0, "opum: no Core-known modules are installed\n", ""]);
});

test("update with opum.exe, and off win32: no line", async () => {
  const exe = await update(true, () => false);
  expect([exe.code, exe.err.includes(t.POWERSHELL)]).toEqual([130, false]);
  const darwin = await update(true, () => true, "darwin");
  expect([darwin.code, darwin.err.includes(t.POWERSHELL)]).toEqual([130, false]);
});
