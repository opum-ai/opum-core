import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandFolder, foreignCommand, foreignCommandText, packageCommands } from "../src/installer/commands-answer.js";
import { addModule, updateAll, updateAllWaiting, type InstallerDeps, type WaitingDeps } from "../src/installer/install.js";
import type { ManagerDetection } from "../src/installer/package-manager.js";
import type { KnownModule } from "../src/modules/known-modules.js";
import type { AsyncStartResult, NeverForce } from "../src/launcher/start-program.js";
import { runSetup } from "../src/setup/run.js";
import * as t from "../src/setup/texts.js";
import type { AgentFound, AgentState, Facts, PickItem, Probe, SetupDeps, SkillList } from "../src/setup/types.js";

// OCORE-99: add, update and setup stop before npm could replace another program's command.

const bases: string[] = [];
const freshBase = (): string => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore99-")));
  bases.push(base);
  return base;
};
afterAll(() => {
  for (const base of bases) {
    try {
      chmodSync(join(base, "locked"), 0o700);
    } catch {
      // absent
    }
    rmSync(base, { recursive: true, force: true });
  }
});

const posix = process.platform !== "win32";
const write = (path: string, body: string): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
};
const manifest = (root: string, name: string, bin: Record<string, string> | string): void => {
  const folder = join(root, ...name.split("/"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", bin }));
};
const cmdPath = (folder: string, command: string): string => join(folder, process.platform === "win32" ? `${command}.cmd` : command);
const installForeign = (root: string, command: string, variant: "file" | "link" | "folder"): string => {
  const folder = commandFolder("npm", root, process.platform);
  mkdirSync(folder, { recursive: true });
  const path = cmdPath(folder, command);
  if (variant === "folder") {
    mkdirSync(path, { recursive: true });
  } else if (variant === "link" && posix) {
    const outside = join(root, "..", "other-program");
    write(outside, "other");
    symlinkSync(outside, path);
  } else {
    write(path, "another program\n");
  }
  return path;
};
const layout = (base: string, name = "prefix"): { prefix: string; root: string; folder: string } => {
  const prefix = join(base, name);
  const root = process.platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
  return { prefix, root, folder: commandFolder("npm", root, process.platform) };
};

// ---- the rule on real folders -------------------------------------------------

test("POSIX: absent or ours is null; a file, folder, foreign or broken-elsewhere link is named", () => {
  if (!posix) return;
  const base = freshBase();
  const { root, folder } = layout(base);
  const pkg = join(root, "@opum-ai", "tasks");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const command = join(folder, "opum-tasks");
  const check = () => foreignCommand(root, process.platform, "@opum-ai/tasks", ["opum-tasks"]);

  expect(check()).toBeNull();
  // Relative link text, target absent: still ours.
  symlinkSync("../lib/node_modules/@opum-ai/tasks/missing.js", command);
  expect(check()).toBeNull();
  rmSync(command);
  // Absolute link text, target absent: still ours.
  symlinkSync(join(pkg, "also-missing.js"), command);
  expect(check()).toBeNull();
  rmSync(command);
  // A link into another package of the same name is foreign.
  const other = join(base, "otherprefix", "lib", "node_modules", "@opum-ai", "tasks", "cli.js");
  write(other, "");
  symlinkSync(other, command);
  expect(check()).toBe(command);
  rmSync(command);
  // A broken link outside our package is foreign.
  symlinkSync(join(base, "nowhere", "cli.js"), command);
  expect(check()).toBe(command);
  rmSync(command);
  // A regular file, a folder and a link escaping the package are foreign.
  write(command, "other");
  expect(check()).toBe(command);
  rmSync(command);
  mkdirSync(command);
  expect(check()).toBe(command);
  rmSync(command, { recursive: true });
  symlinkSync(join(pkg, "..", "..", "..", "other-program"), command);
  expect(check()).toBe(command);
  rmSync(command);
  // A relative link with `..` that escapes the package is foreign even if it names it.
  symlinkSync(join(pkg, "..", "tasks", "..", "..", "..", "..", "outside.js"), command);
  expect(check()).toBe(command);
});

test("POSIX: a prefix reached through a link, and a prefix with a space, are ours", () => {
  if (!posix) return;
  const base = freshBase();
  const realPrefix = join(base, "real prefix");
  const root = join(realPrefix, "lib", "node_modules");
  const pkg = join(root, "@opum-ai", "tasks");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(join(realPrefix, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@opum-ai/tasks/cli.js", join(realPrefix, "bin", "opum-tasks"));
  // Reached through a link to the prefix.
  const linkedPrefix = join(base, "linked-prefix");
  symlinkSync(realPrefix, linkedPrefix, "dir");
  const linkedRoot = join(linkedPrefix, "lib", "node_modules");
  expect(foreignCommand(linkedRoot, process.platform, "@opum-ai/tasks", ["opum-tasks"])).toBeNull();
  // Absolute link text written with the linked prefix.
  rmSync(join(realPrefix, "bin", "opum-tasks"));
  symlinkSync(join(linkedRoot, "@opum-ai", "tasks", "cli.js"), join(realPrefix, "bin", "opum-tasks"));
  expect(foreignCommand(linkedRoot, process.platform, "@opum-ai/tasks", ["opum-tasks"])).toBeNull();
});

test("a linked prefix whose node_modules is a link too keeps its own command, also when its file is gone", () => {
  if (!posix) return;
  const base = freshBase();
  const real = join(base, "node22");
  const packages = join(base, "packages");
  mkdirSync(join(real, "bin"), { recursive: true });
  mkdirSync(join(real, "lib"));
  mkdirSync(join(packages, "@opum-ai", "tasks"), { recursive: true });
  symlinkSync(packages, join(real, "lib", "node_modules"), "dir");
  const prefix = join(base, "current");
  symlinkSync(real, prefix, "dir");
  const root = join(prefix, "lib", "node_modules");
  const command = join(prefix, "bin", "opum-tasks");
  const judged = () => foreignCommand(root, process.platform, "@opum-ai/tasks", ["opum-tasks"]);
  symlinkSync("../lib/node_modules/@opum-ai/tasks/cli.js", command);
  expect(judged()).toBeNull();
  writeFileSync(join(packages, "@opum-ai", "tasks", "cli.js"), "#!/usr/bin/env node\n");
  expect(judged()).toBeNull();
  // Another package there, and our package's name in another node_modules, stay foreign.
  mkdirSync(join(base, "other", "node_modules", "@opum-ai", "tasks"), { recursive: true });
  for (const text of ["../lib/node_modules/@other/tasks/cli.js", "../lib/node_modules/@opum-ai/tasks/../../x.js", "../../other/node_modules/@opum-ai/tasks/cli.js"]) {
    rmSync(command);
    symlinkSync(text, command);
    expect(judged()).toBe(command);
  }
});

test("packageCommands adds manifest bin commands and Bun's two commands", () => {
  const base = freshBase();
  const root = join(base, "lib", "node_modules");
  manifest(root, "@opum-ai/tasks", { quest: "cli.js", "opum-tasks": "cli.js" });
  expect(packageCommands(root, "@opum-ai/tasks").sort()).toEqual(["opum-tasks", "quest"]);
  expect(packageCommands(root, "bun").sort()).toEqual(["bun", "bunx"]);
  manifest(root, "tool", "cli.js");
  expect(packageCommands(root, "tool")).toEqual(["tool"]);
  // A known package with no manifest still names its known commands, never the legacy alias.
  expect(packageCommands(join(base, "none"), "@opum-ai/tracker")).toEqual(["opum-tracker"]);
  expect(packageCommands(join(base, "none"), "@opum-ai/context")).toEqual(["opum-context"]);
  expect(packageCommands(join(base, "none"), "@opum-ai/tasks")).toEqual(["opum-tasks"]);
});

test("foreignCommandText names the command from the path, without .cmd or .ps1", () => {
  expect(foreignCommandText("/usr/local/bin/bunx")).toStartWith("Another program named bunx is already there:\n");
  expect(foreignCommandText("/usr/local/bin/opum-tasks")).toStartWith("Another program named opum-tasks is already there:\n");
  expect(foreignCommandText("C:\\npm\\opum-tasks.cmd")).toStartWith("Another program named opum-tasks is already there:\n");
  expect(foreignCommandText("C:\\npm\\opum-context.PS1")).toStartWith("Another program named opum-context is already there:\n");
});

const SH = `#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/node" "$basedir/node_modules/@opum-ai/tasks/cli.js" "$@"\n`;
const CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@opum-ai\\tasks\\cli.js" %*',
  "",
].join("\r\n");
const PS1 = [
  "#!/usr/bin/env pwsh",
  "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
  '$exe=""',
  'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) { $exe=".exe" }',
  '$ret=0',
  'if (Test-Path "$basedir/node$exe") {',
  '  & "$basedir/node$exe"  "$basedir/node_modules/@opum-ai/tasks/cli.js" $args',
  "  $ret=$LASTEXITCODE",
  "} else {",
  '  & "node$exe"  "$basedir/node_modules/@opum-ai/tasks/cli.js" $args',
  "  $ret=$LASTEXITCODE",
  "}",
  "exit $ret",
  "",
].join("\r\n");

test("win32: npm's sh, cmd and ps1 are ours; each one alone foreign is named", () => {
  const base = freshBase();
  const root = join(base, "node_modules");
  const folder = commandFolder("npm", root, "win32");
  mkdirSync(folder, { recursive: true });
  const paths = { "": join(folder, "opum-tasks"), ".cmd": join(folder, "opum-tasks.cmd"), ".ps1": join(folder, "opum-tasks.ps1") };
  const check = () => foreignCommand(root, "win32", "@opum-ai/tasks", ["opum-tasks"]);
  expect(check()).toBeNull();
  write(paths[""], SH);
  write(paths[".cmd"], CMD);
  write(paths[".ps1"], PS1);
  expect(check()).toBeNull();
  for (const ext of ["", ".cmd", ".ps1"] as const) {
    const saved = readFileSync(paths[ext], "utf8");
    write(paths[ext], ext === ".cmd" ? "@echo off\nother.exe %*\n" : ext === ".ps1" ? "Write-Output other\n" : "#!/bin/sh\necho other\n");
    expect(check()).toBe(paths[ext]);
    write(paths[ext], saved);
  }
  // A file merely mentioning our package path, in npm's language, is still foreign.
  write(paths[""], `#!/bin/sh\nbasedir=$(dirname "$0")\necho "$basedir/node_modules/@opum-ai/tasks/cli.js" "$@"\n`);
  expect(check()).toBe(paths[""]);
  write(paths[""], SH);
  write(paths[".cmd"], '@echo off\nnode "%~dp0\\node_modules\\@opum-ai\\tasks\\cli.js" %*\n');
  expect(check()).toBe(paths[".cmd"]);
  write(paths[".cmd"], CMD);
  write(paths[".ps1"], '#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\nWrite-Output "$basedir/node_modules/@opum-ai/tasks/cli.js" $args\n');
  expect(check()).toBe(paths[".ps1"]);
});

/** The file without extension as npm 12.2.3 writes it (cmd-shim 9), word for word. */
const SH12 = [
  "#!/bin/sh",
  `basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")`,
  'basedir_win="$basedir"',
  "",
  "case `uname -a` in",
  "  *CYGWIN*|*MINGW*|*MSYS*)",
  "    if command -v cygpath > /dev/null 2>&1; then",
  '      basedir_win=`cygpath -w "$basedir"`',
  "    fi",
  "  ;;",
  "  *WSL2*)",
  "    if command -v wslpath > /dev/null 2>&1; then",
  '      basedir_win="$(wslpath -w "$basedir" 2> /dev/null)"',
  '      if [ $? -ne 0 ] || [ -z "$basedir_win" ]; then',
  '        echo "Error: wslpath failed to convert path. WSL environment may be misconfigured." >&2',
  "        exit 1",
  "      fi",
  "    fi",
  "  ;;",
  "esac",
  "",
  'PROG_EXE="$basedir/node.exe"',
  'if ! [ -x "$PROG_EXE" ]; then',
  '  PROG_EXE="$basedir/node"',
  '  if ! [ -x "$PROG_EXE" ]; then',
  "    PROG_EXE=node",
  '    if ! [ -x "$PROG_EXE" ]; then',
  "      PROG_EXE=node.exe",
  "    fi",
  "  fi",
  "fi",
  "",
  'exec "$PROG_EXE"  "$basedir_win/node_modules/@opum-ai/tasks/cli.js" "$@"',
  "",
].join("\n");

test("win32: npm 12's file is ours; with another package or another program in it, it is foreign", () => {
  const root = join(freshBase(), "node_modules");
  const path = join(commandFolder("npm", root, "win32"), "opum-tasks");
  const check = (body: string) => {
    write(path, body);
    return foreignCommand(root, "win32", "@opum-ai/tasks", ["opum-tasks"]);
  };
  expect(check(SH12)).toBeNull();
  expect(check(SH12.replace("@opum-ai/tasks", "other"))).toBe(path);
  expect(check(SH12.replace("PROG_EXE=node.exe", "PROG_EXE=other.exe"))).toBe(path);
});

test("win32: an unreadable shim is foreign", () => {
  if (process.platform === "win32") return;
  const base = freshBase();
  const root = join(base, "node_modules");
  const folder = commandFolder("npm", root, "win32");
  write(join(folder, "opum-tasks.cmd"), CMD);
  chmodSync(join(folder, "opum-tasks.cmd"), 0o000);
  expect(foreignCommand(root, "win32", "@opum-ai/tasks", ["opum-tasks"])).toBe(join(folder, "opum-tasks.cmd"));
});

const BUN_SH = [
  "#!/bin/sh",
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
  "",
  "case `uname` in",
  "    *CYGWIN*|*MINGW*|*MSYS*) basedir=`cygpath -w \"$basedir\"`;;",
  "esac",
  "",
  'exec "$basedir/node_modules/bun/bin/bun.exe"   "$@"',
  "",
].join("\n");
const BUN_CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\bun\\bin\\bun.exe"   %*',
  "",
].join("\r\n");
const BUN_PS1 = [
  "#!/usr/bin/env pwsh",
  "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
  "",
  '$exe=""',
  'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
  "  # Fix case when both the Windows and Linux builds of Node",
  "  # are installed in the same directory",
  '  $exe=".exe"',
  "}",
  "# Support pipeline input",
  "if ($MyInvocation.ExpectingInput) {",
  '  $input | & "$basedir/node_modules/bun/bin/bun.exe"   $args',
  "} else {",
  '  & "$basedir/node_modules/bun/bin/bun.exe"   $args',
  "}",
  "exit $LASTEXITCODE",
  "",
].join("\r\n");

test("win32: npm's files for Bun with no #! line are ours; a path into another package in each is foreign", () => {
  const base = freshBase();
  const root = join(base, "node_modules");
  const folder = commandFolder("npm", root, "win32");
  mkdirSync(folder, { recursive: true });
  const paths = { "": join(folder, "bun"), ".cmd": join(folder, "bun.cmd"), ".ps1": join(folder, "bun.ps1") };
  const check = () => foreignCommand(root, "win32", "bun", ["bun"]);
  write(paths[""], BUN_SH);
  write(paths[".cmd"], BUN_CMD);
  write(paths[".ps1"], BUN_PS1);
  expect(check()).toBeNull();
  for (const ext of ["", ".cmd", ".ps1"] as const) {
    const saved = readFileSync(paths[ext], "utf8");
    const other =
      ext === ".cmd"
        ? BUN_CMD.replace("node_modules\\bun\\bin\\bun.exe", "node_modules\\other\\bin\\other.exe")
        : (ext === ".ps1" ? BUN_PS1 : BUN_SH).replace("node_modules/bun/bin/bun.exe", "node_modules/other/bin/other.exe");
    write(paths[ext], other);
    expect(check()).toBe(paths[ext]);
    write(paths[ext], saved);
  }
  // A hand-written .cmd that starts another program and only mentions our path in a REM line is foreign.
  write(
    paths[".cmd"],
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      "other-program.exe %*",
      'REM "%dp0%\\node_modules\\bun\\bin\\bun.exe"',
      "",
    ].join("\r\n"),
  );
  expect(check()).toBe(paths[".cmd"]);
});

// ---- add and update -----------------------------------------------------------

function installerDeps(root: string, runs: string[][], overrides: Partial<InstallerDeps> = {}): InstallerDeps {
  return {
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => root,
    run: (_manager, args) => {
      runs.push([...args]);
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: () => ({ version: "1.5.0", deprecated: false }),
    installedVersion: () => null,
    platform: process.platform,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
    ...overrides,
  };
}
const io = () => {
  const state = { out: "", err: "" };
  return {
    state,
    io: {
      stdout: { write: (chunk: string) => void (state.out += chunk) },
      stderr: { write: (chunk: string) => void (state.err += chunk) },
    },
  };
};
const EXACT = (path: string) => foreignCommandText(path);
const variants = (): readonly ("file" | "folder" | "link")[] => (posix ? ["file", "folder", "link"] : ["file", "folder"]);

test("add stops before npm for a foreign file, link or folder, leaving it untouched", () => {
  for (const variant of variants()) {
    const base = freshBase();
    const { root } = layout(base);
    manifest(root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
    const path = installForeign(root, "opum-tasks", variant);
    const before = variant === "folder" ? "" : variant === "link" ? readlinkSync(path, "utf8") : readFileSync(path, "utf8");
    const runs: string[][] = [];
    const { state, io: streams } = io();
    const code = addModule("tasks", streams, installerDeps(root, runs));
    expect(code).not.toBe(0);
    expect(code).toBe(6);
    expect(runs).toEqual([]);
    expect(state.err).toBe(EXACT(path));
    expect(state.err).not.toContain("--no-force");
    if (variant === "folder") expect(lstatSync(path).isDirectory()).toBe(true);
    else if (variant === "link") expect(readlinkSync(path, "utf8")).toBe(before);
    else expect(readFileSync(path, "utf8")).toBe(before);
  }
});

test("a normal add calls npm once with --no-force", () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
  const runs: string[][] = [];
  const { state, io: streams } = io();
  expect(addModule("tasks", streams, installerDeps(root, runs))).toBe(0);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toEqual(["install", "-g", "--no-force", "--ignore-scripts", "@opum-ai/tasks@1.5.0"]);
  expect(state.err).toBe("");
});

test("add context and tasks ignore another program's lore and quest in npm's folder", () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, "@opum-ai/context", { "opum-context": "cli.js" });
  manifest(root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
  const lore = installForeign(root, "lore", "file");
  const quest = installForeign(root, "quest", "file");
  const runs: string[][] = [];
  const { state, io: streams } = io();
  expect(addModule("context", streams, installerDeps(root, runs))).toBe(0);
  expect(addModule("tasks", streams, installerDeps(root, runs))).toBe(0);
  expect(runs).toEqual([
    ["install", "-g", "--no-force", "--ignore-scripts", "@opum-ai/context@1.5.0"],
    ["install", "-g", "--no-force", "--ignore-scripts", "@opum-ai/tasks@1.5.0"],
  ]);
  expect(state.err).toBe("");
  expect([readFileSync(lore, "utf8"), readFileSync(quest, "utf8")]).toEqual(["another program\n", "another program\n"]);
});

test("add stops when npm doesn't say where its global folder is", () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
  const runs: string[][] = [];
  const { state, io: streams } = io();
  const code = addModule("tasks", streams, installerDeps(root, runs, { globalRoot: () => null }));
  expect([code, runs, state.err]).toEqual([
    6,
    [],
    "npm didn't say where its global folder is, so nothing was changed. Run this again.\n",
  ]);
});

const PAIRS: readonly KnownModule[] = [
  { id: "alpha", command: "opum-alpha", packageName: "@opum-ai/alpha", pair: "alpha-beta" },
  { id: "beta", command: "opum-beta", packageName: "@opum-ai/beta", pair: "alpha-beta" },
  { id: "gamma", command: "opum-gamma", packageName: "@opum-ai/gamma", pair: "gamma-delta" },
  { id: "delta", command: "opum-delta", packageName: "@opum-ai/delta", pair: "gamma-delta" },
] as unknown as KnownModule[];
const prepareWorld = (base: string): string => {
  const { root } = layout(base);
  for (const module of PAIRS) manifest(root, module.packageName, { [module.command]: "cli.js" });
  return root;
};

test("update stops before installing the first pair when a later pair's command is foreign", () => {
  for (const variant of variants()) {
    const base = freshBase();
    const root = prepareWorld(base);
    const path = installForeign(root, "opum-gamma", variant);
    const runs: string[][] = [];
    const { state, io: streams } = io();
    const code = updateAll(streams, installerDeps(root, runs), PAIRS);
    expect([code, runs, state.err]).toEqual([6, [], EXACT(path)]);
    if (variant === "folder") expect(lstatSync(path).isDirectory()).toBe(true);
    else if (variant === "link") expect(existsSync(path) || lstatSync(path).isSymbolicLink()).toBe(true);
    else expect(readFileSync(path, "utf8")).toBe("another program\n");
  }
});

test("updateAllWaiting checks every pair before planning any install", async () => {
  const base = freshBase();
  const root = prepareWorld(base);
  const path = installForeign(root, "opum-delta", "file");
  const runs: string[][] = [];
  const prepared: string[][] = [];
  const waiting: WaitingDeps = {
    prepare: (_manager, args) => {
      prepared.push([...args]);
      return async () => ({ outcome: "done", status: 0, stdout: "", stderr: "", ending: "own", tries: 1 });
    },
    answers: () => true,
  };
  const { state, io: streams } = io();
  const code = await updateAllWaiting(streams, { ...installerDeps(root, runs), ...waiting }, PAIRS);
  expect([code, runs, prepared, state.err]).toEqual([6, [], [], EXACT(path)]);
});

test("a normal update installs each pair once with --no-force", () => {
  const base = freshBase();
  const root = prepareWorld(base);
  const runs: string[][] = [];
  const { state, io: streams } = io();
  expect(updateAll(streams, installerDeps(root, runs), PAIRS)).toBe(0);
  expect(runs).toEqual([
    [
      "install",
      "-g",
      "--no-force",
      "--ignore-scripts",
      "@opum-ai/alpha@1.5.0",
      "@opum-ai/beta@1.5.0",
      "--fetch-timeout=120000",
      "--fetch-retries=1",
    ],
    [
      "install",
      "-g",
      "--no-force",
      "--ignore-scripts",
      "@opum-ai/gamma@1.5.0",
      "@opum-ai/delta@1.5.0",
      "--fetch-timeout=120000",
      "--fetch-retries=1",
    ],
  ]);
  expect(state.err).toBe("");
});

test("update stops when npm doesn't say where its global folder is", () => {
  const base = freshBase();
  const root = prepareWorld(base);
  const runs: string[][] = [];
  const { state, io: streams } = io();
  const code = updateAll(
    streams,
    installerDeps(root, runs, { globalRoot: () => null, installedVersion: () => "1.5.0" }),
    PAIRS,
  );
  expect([code, runs, state.err]).toEqual([
    6,
    [],
    "npm didn't say where its global folder is, so nothing was changed. Run this again.\n",
  ]);
});

// ---- setup --------------------------------------------------------------------

const PACKAGES = { tasks: "@opum-ai/tasks", context: "@opum-ai/context", tracker: "@opum-ai/tracker" };
const CLAUDE: AgentFound = { id: "claude", version: "2.1.358", path: "/bin/claude" };
const SKILLS: SkillList = { kind: "read", withoutDetails: [], productNotes: {}, skills: [] };

interface World {
  root?: string;
  globalRoot?: string | null;
  manager?: ManagerDetection;
  installed?: Record<string, string>;
  halfway?: string[];
  bun?: string | null;
  terminal?: boolean;
  answers?: (boolean | null)[];
  installs?: Record<string, AsyncStartResult["outcome"]>;
  /** What wholeVersion says after a done install, by package; absent is the installed version. */
  wholeAfter?: Record<string, string | null>;
  agents?: AgentFound[];
  states?: Partial<Record<string, AgentState | null>>;
}
async function setup(argv: string[], world: World = {}) {
  const state = {
    out: "",
    err: "",
    installs: [] as string[],
    actions: [] as string[],
    managers: [] as string[],
    asked: [] as string[],
    started: [] as string[],
    atAsk: [] as string[],
  };
  const base = freshBase();
  const root = world.root === undefined ? join(base, "g", "lib", "node_modules") : world.root;
  const globalRoot = world.globalRoot === undefined ? root : world.globalRoot;
  mkdirSync(join(base, "g", "lib", "node_modules"), { recursive: true });
  const current: Record<string, string> = { ...(world.installed ?? {}) };
  const after = new Map<string, string | null>();
  const installer: InstallerDeps = {
    detect: () => world.manager ?? { ok: true, manager: "npm" },
    globalRoot: () => globalRoot,
    run: () => {
      throw new Error("setup starts its installs itself");
    },
    versionInfo: (_manager, name) => ({
      version: name === "@opum-ai/core" ? "1.0.3" : "1.0.2",
      deprecated: false,
    }),
    installedVersion: (_manager, name) => current[name] ?? null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  const probe: Probe = {
    system: () => ({
      platform: "linux",
      os: "Linux",
      arch: "x64",
      nodeVersion: "24.4.0",
      glibc: true,
      sudo: false,
      linuxIds: ["ubuntu"],
    }),
    version: (command) => {
      if (command === "git") return "2.51.0";
      if (command === "bun") return world.bun ?? null;
      if (command === "opum") return "1.0.3";
      return "11.21.3";
    },
    onPath: (command) => command === "opum" || command === "npm",
    writable: () => true,
    inProject: () => false,
    coreVersion: () => "1.0.3",
    wholeVersion: (_manager, _root, name) => {
      if (after.has(name)) return after.get(name) ?? null;
      if (current[name] !== undefined) return current[name] ?? null;
      if (world.halfway?.includes(name)) return null;
      return null;
    },
    present: (_root, name) => (world.halfway?.includes(name) ?? false) || current[name] !== undefined,
    where: () => null,
  };
  const deps: SetupDeps = {
    installer,
    probe,
    agents: {
      find: async () => ({ kind: "found", agents: world.agents ?? [] }),
      state: async (agent) => {
        const known = world.states?.[agent.id];
        return known === undefined ? { marketplace: "missing", plugins: [] } : known;
      },
      command: (agent, action) => `${agent} add ${action.kind === "plugin" ? action.name : "marketplace"}`,
      run: async (agent, action) => {
        state.actions.push(`${agent.id} ${action.kind === "plugin" ? action.name : "marketplace"}`);
        return { kind: "done" };
      },
    },
    readSkills: async () => SKILLS,
    openQuestions: () => {
      const answers = [...(world.answers ?? [])];
      return {
        confirm: async (question) => {
          state.asked.push(question);
          state.atAsk.push(state.out);
          const answer = answers.shift();
          return answer === undefined ? true : answer;
        },
        pick: async (list: string, _items: readonly PickItem[]) => {
          state.asked.push(list);
          return [];
        },
        close: () => "closed",
      };
    },
    prepareInstall: (manager, args) => {
      const spec = args[args.length - 1] as string;
      state.started.push(spec);
      return async () => {
        state.managers.push(manager);
        state.installs.push(spec);
        const name = spec.replace(/(?<=.)@[^@]*$/, "");
        const outcome = world.installs?.[name] ?? "done";
        if (outcome === "done") {
          if (world.wholeAfter !== undefined && name in world.wholeAfter) after.set(name, world.wholeAfter[name] ?? null);
          else current[name] = spec.slice(name.length + 1);
        }
        return { outcome, status: outcome === "done" ? 0 : 1, stdout: "", stderr: "", ending: "own", tries: 1 };
      };
    },
  };
  const streams = {
    terminal: world.terminal ?? false,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
  const code = await runSetup(argv, streams, deps);
  return { code, ...state };
}

test("setup stops before Continue and starts nothing when a repair command path is foreign", async () => {
  for (const variant of variants()) {
    const base = freshBase();
    const { root } = layout(base);
    manifest(root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
    const path = installForeign(root, "opum-tasks", variant);
    const run = await setup([], {
      root,
      terminal: true,
      halfway: [PACKAGES.tasks],
      answers: [false, false, false],
    });
    expect([run.code, run.installs, run.started, run.err]).toEqual([6, [], [], EXACT(path)]);
    expect(run.asked).not.toContain(t.CONTINUE);
    if (variant === "folder") expect(lstatSync(path).isDirectory()).toBe(true);
    else if (variant === "link") expect(lstatSync(path).isSymbolicLink()).toBe(true);
    else expect(readFileSync(path, "utf8")).toBe("another program\n");
  }
});

test("setup stops before a dry run, --yes or Continue when a command path is foreign, Bun step included", async () => {
  const base = freshBase();
  const { root, prefix } = layout(base);
  const bunx = join(prefix, "bin", "bunx");
  write(bunx, "other bunx\n");
  // Dry run with a Bun step stops before printing what it would run.
  const dry = await setup(["--dry-run", "--products", "tracker"], { root, terminal: true, answers: [true] });
  expect([dry.code, dry.installs, dry.started, dry.err]).toEqual([6, [], [], EXACT(bunx)]);
  expect(dry.out).not.toContain("Setup would run:");
  // With a person the Bun question is asked, then the foreign bunx stops before Continue.
  const asked = await setup(["--products", "tracker"], { root, terminal: true, answers: [true] });
  expect([asked.code, asked.installs, asked.started, asked.err]).toEqual([6, [], [], EXACT(bunx)]);
  expect(asked.asked).not.toContain(t.CONTINUE);
  // --yes checks product install steps too, before anything changes.
  const tasksBase = freshBase();
  const tasksLayout = layout(tasksBase);
  manifest(tasksLayout.root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
  const foreignTask = installForeign(tasksLayout.root, "opum-tasks", "file");
  const yes = await setup(["--yes", "--products", "tasks"], { root: tasksLayout.root });
  expect([yes.code, yes.installs, yes.started, yes.err]).toEqual([6, [], [], EXACT(foreignTask)]);
  const dryProduct = await setup(["--dry-run", "--products", "tasks"], { root: tasksLayout.root });
  expect([dryProduct.code, dryProduct.installs, dryProduct.started, dryProduct.err]).toEqual([6, [], [], EXACT(foreignTask)]);
});

test("setup stops when npm doesn't say where its global folder is", async () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, "@opum-ai/tasks", { "opum-tasks": "cli.js" });
  const run = await setup(["--yes", "--products", "tasks"], { root, globalRoot: null });
  expect([run.code, run.installs, run.started, run.actions, run.err]).toEqual([
    6,
    [],
    [],
    [],
    "npm didn't say where its global folder is, so nothing was changed. Run this again.\n",
  ]);
});

test("No at Continue with npm: without an earlier question it ends everything; with one only the repair is left out", async () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, PACKAGES.tasks, { "opum-tasks": "cli.js" });
  manifest(root, PACKAGES.context, { "opum-context": "cli.js" });
  const states = { claude: { marketplace: "missing" as const, plugins: [] } };
  const only = await setup(["--products", "tasks,context,tracker", "--skills", "none"], {
    root,
    terminal: true,
    installed: { [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" },
    halfway: [PACKAGES.tasks],
    states,
    agents: [CLAUDE],
    answers: [false],
  });
  expect([only.code, only.installs, only.actions, only.asked]).toEqual([0, [], [], [t.CONTINUE]]);
  expect(only.out).toContain(
    t.notInstalled("Opum Tasks", t.repairLeftOut, "npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2"),
  );
  expect(only.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);

  const asked = await setup([], {
    root,
    terminal: true,
    installed: { [PACKAGES.tracker]: "1.0.2" },
    halfway: [PACKAGES.tasks],
    states,
    agents: [CLAUDE],
    answers: [true, false],
  });
  expect([asked.code, asked.installs, asked.actions, asked.asked]).toEqual([
    6,
    ["@opum-ai/context@1.0.2"],
    ["claude marketplace", "claude opum-context"],
    [t.PRODUCT_QUESTIONS.context, t.CONTINUE],
  ]);
  expect(asked.out).toContain(
    t.notInstalled("Opum Tasks", t.repairLeftOut, "npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2"),
  );
});

test("No to every question changes nothing, in no agent either", async () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, PACKAGES.tasks, { "opum-tasks": "cli.js" });
  manifest(root, PACKAGES.context, { "opum-context": "cli.js" });
  // Context works, but Claude Code doesn't have its plugin.
  const states = { claude: { marketplace: "missing" as const, plugins: [] } };
  const common = { root, terminal: true, states, agents: [CLAUDE] };
  const questions = [t.PRODUCT_QUESTIONS.tracker, t.CONTINUE];
  const broken = { ...common, installed: { [PACKAGES.context]: "1.0.2" }, halfway: [PACKAGES.tasks] };
  const whole = { ...common, installed: { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2" } };
  for (const facts of [broken, whole]) {
    const no = await setup(["--skills", "none"], { ...facts, answers: [false, false] });
    expect([no.code, no.installs, no.actions, no.asked]).toEqual([0, [], [], questions]);
    expect(no.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);
  }
  // A Yes that falls away with Bun asks for nothing either.
  const bun = await setup(["--skills", "none"], { ...whole, answers: [true, false, false] });
  expect([bun.code, bun.installs, bun.actions, bun.asked.length, bun.asked.at(-1)]).toEqual([0, [], [], 3, t.CONTINUE]);
  // Tracker named and Bun agreed to is a Yes: no further question.
  const named = await setup(["--products", "tasks,context,tracker", "--skills", "none"], { ...whole, answers: [true] });
  expect([named.code, named.asked.length, named.actions.length]).toEqual([0, 1, 3]);
  const yes = await setup(["--skills", "none"], { ...whole, answers: [false, true] });
  expect([yes.code, yes.installs, yes.asked]).toEqual([0, [], questions]);
  expect(yes.actions).toEqual(["claude marketplace", "claude opum-tasks", "claude opum-context"]);
});

// ---- Continue and repairs with npm -------------------------------------------

test("a broken Tasks with npm is asked once, named, and No leaves it out with one entry", async () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, PACKAGES.tasks, { "opum-tasks": "cli.js" });
  const no = await setup([], {
    root,
    terminal: true,
    halfway: [PACKAGES.tasks],
    answers: [false, false, false],
  });
  expect([no.code, no.installs, no.started]).toEqual([0, [], []]);
  expect(no.asked).toEqual([t.PRODUCT_QUESTIONS.context, t.PRODUCT_QUESTIONS.tracker, t.CONTINUE]);
  expect(no.out).toContain(t.repair("Opum Tasks"));
  expect(no.atAsk.at(-1)).toContain(t.repair("Opum Tasks"));
  expect(no.out).toContain(
    t.notInstalled("Opum Tasks", t.repairLeftOut, "npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2"),
  );
  expect(no.out.match(/Opum Tasks: you said no to the repair/g)).toHaveLength(1);
  expect(no.out).toContain("Nothing was changed.");
  expect(no.out).not.toContain("Repairing with Bun");

  const yes = await setup([], {
    root,
    terminal: true,
    halfway: [PACKAGES.tasks],
    answers: [false, false, true],
  });
  expect([yes.code, yes.installs]).toEqual([0, ["@opum-ai/tasks@1.0.2"]]);
  expect(yes.out).toContain(t.repair("Opum Tasks"));

  const auto = await setup(["--yes"], {
    root,
    halfway: [PACKAGES.tasks],
    installed: { [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" },
  });
  expect([auto.code, auto.installs, auto.asked]).toEqual([0, ["@opum-ai/tasks@1.0.2"], []]);
  expect(auto.out).not.toContain(t.repair("Opum Tasks"));
});

// ---- BUN_FORCE before Bun repair commands -------------------------------------

const BUN: ManagerDetection = { ok: true, manager: "bun" };
const SENTENCE = t.wrap(t.BUN_FORCE);

test("the Bun warning stands before mayNotStart, stillAt and stoppedBroken, and never for npm", async () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, PACKAGES.tasks, { "opum-tasks": "cli.js" });
  const bunCommand = "bun add -g --ignore-scripts --force @opum-ai/tasks@1.0.2";
  const cases: [World["wholeAfter"], AsyncStartResult["outcome"], string][] = [
    [{ [PACKAGES.tasks]: null }, "done", t.mayNotStart("Opum Tasks", bunCommand)],
    [{ [PACKAGES.tasks]: "1.0.0" }, "done", t.stillAt("Opum Tasks", "1.0.0", "1.0.2", bunCommand)],
    [undefined, "stopped", t.stoppedBroken(["Opum Core 1.0.3"], "Opum Tasks", bunCommand)],
  ];
  for (const [wholeAfter, outcome, text] of cases) {
    const bunWorld: World = {
      root,
      manager: BUN,
      halfway: [PACKAGES.tasks],
      installed: { [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" },
    };
    if (wholeAfter !== undefined) bunWorld.wholeAfter = wholeAfter;
    if (outcome === "stopped") bunWorld.installs = { [PACKAGES.tasks]: "stopped" };
    const bun = await setup(["--yes"], bunWorld);
    expect(bun.out).toContain(SENTENCE);
    expect(bun.out.lastIndexOf(SENTENCE)).toBeLessThan(bun.out.indexOf(t.wrap(text)));
    expect(bun.out.lastIndexOf(SENTENCE)).toBeGreaterThan(bun.out.indexOf("Installing Opum Tasks"));
    const npmWorld: World = {
      root,
      halfway: [PACKAGES.tasks],
      installed: { [PACKAGES.context]: "1.0.2", [PACKAGES.tracker]: "1.0.2" },
    };
    if (wholeAfter !== undefined) npmWorld.wholeAfter = { [PACKAGES.tasks]: wholeAfter[PACKAGES.tasks] ?? "1.0.2" };
    if (outcome === "stopped") npmWorld.installs = { [PACKAGES.tasks]: "stopped" };
    const npm = await setup(["--yes"], npmWorld);
    expect(npm.out).not.toContain(SENTENCE);
  }
});

test("No at Continue to the repair of Tracker leaves Bun out too", async () => {
  const base = freshBase();
  const { root } = layout(base);
  manifest(root, PACKAGES.tracker, { "opum-tracker": "cli.js" });
  const run = await setup([], {
    root,
    terminal: true,
    installed: { [PACKAGES.tasks]: "1.0.2", [PACKAGES.context]: "1.0.2" },
    halfway: [PACKAGES.tracker],
    states: { claude: { marketplace: "missing" as const, plugins: [] } },
    agents: [CLAUDE],
    answers: [true, false],
  });
  expect(run.asked.at(-1)).toBe(t.CONTINUE);
  expect([run.code, run.installs, run.started, run.actions]).toEqual([0, [], [], []]);
  expect(run.out).toEndWith(`\n${t.wrap(t.NOTHING_CHANGED)}`);
});
