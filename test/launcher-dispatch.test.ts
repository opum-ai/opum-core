import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

import { main } from "../src/cli.js";
import { addModule, listInstalled, realInstallerDeps } from "../src/installer/install.js";
import { detectManager, runManager } from "../src/installer/package-manager.js";
import {
  findExecutable,
  LaunchRefusedError,
  parseNpmShimEntry,
  planLaunch,
} from "../src/launcher/presence.js";
import { startProgram } from "../src/launcher/start-program.js";

/**
 * OCORE-5 AC5: real dispatch, stdio, exit-code and signal passthrough, proven
 * on each OS through the BUILT bin under plain Node (`node bin/opum.cjs ...`),
 * not `main()` under bun — spawnSync and process.kill signal semantics differ
 * between the two. It runs against a fake PATH holding a stub module, so it
 * exercises the true spawn path (not the injected fakes in test/cli.test.ts).
 *
 * GATED on OPUM_LAUNCHER_INTEGRATION=1, set only by the node-smoke CI matrix
 * (ubuntu/macos/windows). When the gate is set NOTHING here skips: every test
 * runs and asserts a real per-OS outcome. Requires `dist/` to be built, which
 * the node-smoke job does before this step.
 */

const integration = process.env.OPUM_LAUNCHER_INTEGRATION === "1";
const runTest = integration ? test : test.skip;
const isWindows = process.platform === "win32";
const windowsTest = test.skipIf(!isWindows);
const bin = join(__dirname, "..", "bin", "opum.cjs");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function fixtureDir(): string {
  return mkdtempSync(join(tmpdir(), "opum-launcher-int-"));
}

/** A Node program that records its argv to OPUM_STUB_OUT, echoes, and exits. */
const STUB_JS = `"use strict";
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.OPUM_STUB_OUT) fs.writeFileSync(process.env.OPUM_STUB_OUT, JSON.stringify(args));
if (process.env.OPUM_STUB_ECHO === "1") for (const a of args) process.stdout.write(a + "\\n");
process.exitCode = Number(process.env.OPUM_STUB_CODE || "0");
`;

function writeStubJs(dir: string): void {
  writeFileSync(join(dir, "stub.js"), STUB_JS);
}

/** A fake `npm` program that answers detection/view and records the install argv. */
const NPM_STUB_JS = `"use strict";
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "root" && args[1] === "-g") { process.stdout.write((process.env.OPUM_PM_PREFIX || "") + "\\n"); process.exit(0); }
if (args[0] === "view") { process.stdout.write(JSON.stringify({ version: process.env.OPUM_PM_LATEST || "1.0.0" }) + "\\n"); process.exit(0); }
if (args[0] === "install" || args[0] === "add") { fs.writeFileSync(process.env.OPUM_PM_OUT, JSON.stringify({ argv: args, cwd: process.cwd() })); process.exit(0); }
process.exit(0);
`;

function writeNpmStub(dir: string): void {
  writeFileSync(join(dir, "npm-stub.js"), NPM_STUB_JS);
}

/** A faithful modern npm/cmd-shim `.cmd` wrapping `stub.js` (condition (b), option (a)). */
function npmShim(target: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
    "",
  ].join("\r\n");
}

function writeWindowsShim(dir: string, name: string): void {
  writeWindowsShimTo(dir, name, "stub.js");
}

function writeWindowsShimTo(dir: string, name: string, target: string): void {
  writeFileSync(join(dir, `${name}.cmd`), npmShim(target));
}

/** A `.cmd` that forwards `%*` to node but is NOT a resolvable node shim (condition (b), option (b)). */
function writeRawWindowsCmd(dir: string, name: string): void {
  writeFileSync(join(dir, `${name}.cmd`), "@ECHO off\r\nnode %~dp0stub.js %*\r\n");
}

function writePosixScript(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function runBin(
  dir: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  cwd?: string,
) {
  return spawnSync("node", [bin, ...args], {
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
      ...extraEnv,
    },
    ...(cwd === undefined ? {} : { cwd }),
    encoding: "utf8",
  });
}

/** Install an `opum-echo`-style module on `dir` for this OS, echoing argv and exiting `code`. */
function installEchoModule(dir: string, name: string, code: number): Record<string, string> {
  if (isWindows) {
    writeStubJs(dir);
    writeWindowsShim(dir, name);
    return { OPUM_STUB_ECHO: "1", OPUM_STUB_CODE: String(code) };
  }
  // POSIX carries the exit code in the script itself.
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done\nexit ${code}\n`,
  );
  chmodSync(path, 0o755);
  return {};
}

// ---------------------------------------------------------------------------
// Unit tests (ungated, every OS): the Windows spawn planner. These assert the
// platform rules without a Windows host; the e2e tests below prove them for real.
// ---------------------------------------------------------------------------

test("parseNpmShimEntry resolves a modern npm shim's JS entry (win32 rules)", () => {
  const shim = "C:\\tools\\node_modules\\.bin\\opum-context.cmd";
  expect(parseNpmShimEntry(shim, npmShim("opum-context.js"))).toBe(
    "C:\\tools\\node_modules\\.bin\\opum-context.js",
  );
});

test("parseNpmShimEntry resolves the older cmd-shim template too", () => {
  const shim = "C:\\tools\\node_modules\\.bin\\opum-tasks.cmd";
  const body = [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\..\\opum-tasks\\bin.js" %*',
    ") ELSE (",
    '  node  "%~dp0\\..\\opum-tasks\\bin.js" %*',
    ")",
  ].join("\r\n");
  const entry = parseNpmShimEntry(shim, body);
  expect(entry).not.toBeNull();
  expect(entry).toContain("opum-tasks\\bin.js");
  expect(entry).not.toContain("%~dp0");
});

test("parseNpmShimEntry rejects a .cmd that is not a node shim", () => {
  expect(
    parseNpmShimEntry("C:\\x\\opum-raw.cmd", "@ECHO off\r\nnode %~dp0stub.js %*\r\n"),
  ).toBeNull();
});

test("planLaunch on POSIX returns the command directly, never a shell", () => {
  const plan = planLaunch("/usr/bin/opum-x", ["a&b"], { platform: "linux" });
  expect(plan.file).toBe("/usr/bin/opum-x");
  expect(plan.argv).toEqual(["a&b"]);
  expect(plan.windowsVerbatimArguments).toBeUndefined();
});

const WIN = { platform: "win32", comspec: "cmd.exe", execPath: "node" } as const;

/** Arguments that must reach a module unchanged and never run as a command. */
const HOSTILE = [
  'a"b',
  "x & echo INJECTED",
  "a|b",
  "<in>",
  "^c",
  "%PATH%",
  "!x!",
  "",
  "two words",
  "ends with \\",
  "line one\nline two",
];

/** What Core itself asks of a package manager. */
const SAFE = [
  "view",
  "-g",
  "@opum-ai/tasks@1.0.0-rc.1+build.2",
  "version",
  "--json",
  "--registry=https://registry.npmjs.org/",
];

/** What cmd-shim (npm 7 and later) writes for each global command. */
const CMD_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@opum-ai\\tasks\\bin\\opum-tasks.cjs" %*
`;

/** A Node installation's npm.cmd. */
const NPM_CMD = `:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"
SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"
)
IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"
)

"%NODE_EXE%" "%NPM_CLI_JS%" %*
`;

/** An older npm.cmd, without NPM_PREFIX_JS. */
const OLD_NPM_CMD = `:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_CLI_JS%" prefix -g') DO (
  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"
)
IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"
)

"%NODE_EXE%" "%NPM_CLI_JS%" %*
`;

const BOTH_ENDINGS = [
  ["LF", (text: string) => text],
  ["CRLF", (text: string) => text.replace(/\n/g, "\r\n")],
] as const;

function writeEntry(...segments: string[]): string {
  const path = join(...segments);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

for (const [ending, convert] of BOTH_ENDINGS) {
  test(`cmd-shim's real file starts its entry with every argument (${ending})`, () => {
    const dir = fixtureDir();
    const shim = join(dir, "opum-tasks.cmd");
    writeFileSync(shim, convert(CMD_SHIM));
    const entry = writeEntry(dir, "node_modules/@opum-ai/tasks/bin/opum-tasks.cjs");
    expect(planLaunch(shim, HOSTILE, WIN)).toEqual({
      file: "node",
      argv: [entry, ...HOSTILE],
    });
  });

  for (const [label, text] of [["npm.cmd", NPM_CMD], ["older npm.cmd", OLD_NPM_CMD]] as const) {
    test(`a Node installation's ${label} starts npm-cli.js (${ending})`, () => {
      const dir = fixtureDir();
      const shim = join(dir, "npm.cmd");
      writeFileSync(shim, convert(text));
      const entry = writeEntry(dir, "node_modules/npm/bin/npm-cli.js");
      expect(planLaunch(shim, HOSTILE, WIN)).toEqual({
        file: "node",
        argv: [entry, ...HOSTILE],
      });
    });
  }
}

test("npx.cmd starts npx-cli.js", () => {
  const dir = fixtureDir();
  const shim = join(dir, "npx.cmd");
  writeFileSync(shim, NPM_CMD.replace(/NPM_CLI/g, "NPX_CLI"));
  const entry = writeEntry(dir, "node_modules/npm/bin/npx-cli.js");
  expect(planLaunch(shim, ["a b"], WIN).argv).toEqual([entry, "a b"]);
});

test("a shim's entry is found in every spelling, one level up and without an extension", () => {
  for (const [reference, target] of [
    ["%~dp0\\cli.js", "bin/cli.js"],
    ["%~dp0cli.mjs", "bin/cli.mjs"],
    ["%dp0%cli.cjs", "bin/cli.cjs"],
    ["%dp0%\\..\\pkg\\cli.js", "pkg/cli.js"],
    ["%~dp0\\..\\pkg\\bin\\opum-x", "pkg/bin/opum-x"],
  ] as const) {
    const root = fixtureDir();
    const shim = writeEntry(root, "bin", "opum-x.cmd");
    writeFileSync(shim, `@node  "${reference}" %*\r\n`);
    const entry = writeEntry(root, target);
    expect(planLaunch(shim, ["a b"], WIN).argv).toEqual([entry, "a b"]);
  }
});

test("an entry outside the folder and its parent, a missing one and a folder are not used", () => {
  const root = fixtureDir();
  const shim = writeEntry(root, "prefix", "bin", "opum-x.cmd");
  writeEntry(root, "outside.js");
  mkdirSync(join(root, "prefix", "bin", "folder.js"));
  for (const reference of [
    "%dp0%\\..\\..\\outside.js",
    "%dp0%\\missing.js",
    "%dp0%\\folder.js",
  ]) {
    writeFileSync(shim, `@node  "${reference}" %*\r\n`);
    expect(() => planLaunch(shim, ["a b"], WIN)).toThrow(LaunchRefusedError);
    expect(planLaunch(shim, SAFE, WIN).file).toBe("cmd.exe");
  }
});

test("cmd.exe gets only arguments that mean nothing to it; any other is refused", () => {
  const dir = fixtureDir();
  const shim = join(dir, "opum-broken.cmd");
  writeFileSync(shim, npmShim("missing.js"));
  const plan = planLaunch(shim, SAFE, WIN);
  expect(plan.file).toBe("cmd.exe");
  expect(plan.windowsVerbatimArguments).toBe(true);
  expect(plan.argv.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
  for (const argument of [...HOSTILE, "a&b", "a\\b", "a\r", "a,b", "a;b", "(a)"]) {
    expect(() => planLaunch(shim, ["ok", argument], WIN), JSON.stringify(argument)).toThrow(
      `cannot start ${shim} safely with these arguments`,
    );
  }
});

test("opum reports a refused start on stderr and exits 1", () => {
  let stderr = "";
  const code = main(
    ["raw", "a&b"],
    {
      stdout: { write: () => {} },
      stderr: { write: (chunk) => (stderr += chunk) },
    },
    {
      resolve: (name) => ({ command: `opum-${name}`, path: "C:\\x\\opum-raw.cmd" }),
      detect: () => null,
      list: () => [],
      run: (path) => {
        throw new LaunchRefusedError(path);
      },
      rethrowSignal: () => 143,
    },
  );
  expect(code).toBe(1);
  expect(stderr).toContain("opum: cannot start C:\\x\\opum-raw.cmd safely with these arguments");
});

// ---------------------------------------------------------------------------
// End-to-end through the built bin (integration-gated)
// ---------------------------------------------------------------------------

runTest("dispatch passes argv through and the child's exit code out", () => {
  const dir = fixtureDir();
  const env = installEchoModule(dir, "opum-echo", 3);
  const result = runBin(dir, ["echo", "alpha", "beta"], env);
  expect(result.status).toBe(3);
  expect(result.stdout).toBe("alpha\nbeta\n");
  expect(result.stderr).toBe("");
});

runTest("an unknown module exits non-zero, names opum list, and runs nothing", () => {
  const dir = fixtureDir();
  const result = runBin(dir, ["does-not-exist"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("opum list");
});

runTest("a child terminated abnormally yields the per-OS outcome", () => {
  const dir = fixtureDir();
  if (isWindows) {
    // Windows reports abnormal termination as an exit code, never a signal
    // (spawnSync.signal is always null there; re-raising is POSIX-only). The
    // launcher passes the 128+15 convention through end to end.
    writeStubJs(dir);
    writeWindowsShim(dir, "opum-kill");
    const result = runBin(dir, ["kill"], { OPUM_STUB_CODE: "143" });
    expect(result.status).toBe(143);
    return;
  }
  writePosixScript(dir, "opum-suicide", "kill -TERM $$");
  const result = runBin(dir, ["suicide"]);
  expect(result.signal).toBe("SIGTERM");
});

/** The hazardous arguments: cmd metacharacters, variable syntax, spaces and quotes. */
function hazardousArgs(): { plain: string; args: string[] } {
  const plain = "hello world";
  const args = [
    plain,
    "a b",
    "a&b",
    "a|b",
    "a^b",
    '100%',
    "%PATH%",
    "%~dp0",
    '"quoted"',
    "a<b>c",
  ];
  return { plain, args };
}

runTest("Windows shim (option a): argv arrives literally and cannot inject", () => {
  // Cross-platform invariant: a POSIX command is never shelled.
  expect(planLaunch("/usr/bin/opum-x", ["a&b"], { platform: "linux" }).file).toBe(
    "/usr/bin/opum-x",
  );
  if (!isWindows) return;

  const dir = fixtureDir();
  writeStubJs(dir);
  writeWindowsShim(dir, "opum-shim");
  const out = join(dir, "argv.json");
  const marker = join(dir, "INJECTED.txt");
  const malicious = `x & echo INJECTED> "${marker}"`;
  const { plain, args } = hazardousArgs();
  const input = [...args, malicious];

  const result = runBin(dir, ["shim", ...input], {
    OPUM_STUB_OUT: out,
    OPUM_STUB_CODE: "0",
  });
  expect(result.status).toBe(0);
  // Option (a) spawns node with an argv array: every argument is exact.
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(input);
  expect(input).toContain(plain);
  expect(input).toContain("%PATH%");
  expect(input).toContain("%~dp0");
  // calc-style injection would have created the marker; it must not exist.
  expect(existsSync(marker)).toBe(false);
});

runTest("Windows raw .cmd (option b): safe argv runs, any other is refused and nothing runs", () => {
  expect(planLaunch("/usr/bin/opum-x", ["a&b"], { platform: "darwin" }).file).toBe(
    "/usr/bin/opum-x",
  );
  if (!isWindows) return;

  const dir = fixtureDir();
  writeStubJs(dir);
  writeRawWindowsCmd(dir, "opum-raw");
  const out = join(dir, "argv.json");
  const marker = join(dir, "INJECTED.txt");

  const refused = runBin(dir, ["raw", `x & echo INJECTED> "${marker}"`], {
    OPUM_STUB_OUT: out,
  });
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("safely with these arguments");
  // PATHEXT names the extension, so Windows reports it as `.CMD`.
  expect(refused.stderr.toLowerCase()).toContain("opum-raw.cmd");
  expect(existsSync(out)).toBe(false);
  expect(existsSync(marker)).toBe(false);

  const result = runBin(dir, ["raw", ...SAFE], { OPUM_STUB_OUT: out });
  expect(result.status).toBe(0);
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(SAFE);
});

runTest("a module installed by real npm gets the arguments, streams and exit code unchanged", () => {
  const dir = fixtureDir();
  const source = join(dir, "source");
  const prefix = join(dir, "My Tools");
  mkdirSync(source);
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({ name: "opum-argv-fixture", version: "1.0.0", bin: { "opum-argv": "bin.js" } }),
  );
  writeFileSync(
    join(source, "bin.js"),
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("to-stderr\\n");
process.exitCode = Number(process.env.OPUM_STUB_CODE || "0");
`,
  );
  const npm = findExecutable("npm");
  expect(npm).not.toBeNull();
  const runNpm = (args: string[]) => {
    // The real npm.cmd on Windows: its entry is started with no cmd.exe.
    const plan = planLaunch(npm as string, args, { execPath: "node" });
    expect(plan.windowsVerbatimArguments).toBeUndefined();
    const done = spawnSync(plan.file, [...plan.argv], {
      cwd: source,
      encoding: "utf8",
      env: { ...process.env, npm_config_cache: join(dir, "cache") },
    });
    expect(done.status, done.stderr).toBe(0);
  };
  runNpm(["pack", "--ignore-scripts"]);
  runNpm([
    "install",
    "-g",
    "--prefix",
    prefix,
    "--ignore-scripts",
    "--offline",
    "--no-audit",
    "--no-fund",
    join(source, "opum-argv-fixture-1.0.0.tgz"),
  ]);

  const bins = isWindows ? prefix : join(prefix, "bin");
  for (const code of [0, 1, 7]) {
    const result = runBin(bins, ["argv", ...HOSTILE], { OPUM_STUB_CODE: String(code) });
    expect(result.status, result.stderr).toBe(code);
    expect(result.stdout).toBe(`${JSON.stringify(HOSTILE)}\n`);
    expect(result.stderr).toBe("to-stderr\n");
  }
}, 120_000);

runTest("Windows opum add reaches the package manager through the shell-free path", () => {
  // Cross-platform invariant: a POSIX manager executable is never shelled.
  expect(planLaunch("/usr/bin/npm", ["root", "-g"], { platform: "linux" }).file).toBe(
    "/usr/bin/npm",
  );
  if (!isWindows) return;

  const dir = fixtureDir();
  writeNpmStub(dir);
  // A real npm-style .cmd shim: if the installer spawned it through a shell,
  // the metachar-free argv would still work, but it would go through cmd.exe;
  // planLaunch instead resolves it to node npm-stub.js with no shell at all.
  writeWindowsShimTo(dir, "npm", "npm-stub.js");
  const out = join(dir, "pm-args.json");
  // Invoke the launcher from an unrelated checkout: the manager must still run
  // with its cwd pinned to Core's package root, not this directory.
  const hostile = fixtureDir();
  const repoRoot = join(__dirname, "..");
  const result = runBin(
    dir,
    ["add", "tasks"],
    {
      OPUM_PM_OUT: out,
      // OCORE-74: a fake prefix matches only when it contains Core's own
      // package root (this checkout); detection no longer defaults to npm.
      OPUM_PM_PREFIX: dirname(repoRoot),
      OPUM_PM_LATEST: "9.9.9",
    },
    hostile,
  );
  expect(result.status).toBe(0);
  const recorded = JSON.parse(readFileSync(out, "utf8")) as {
    argv: string[];
    cwd: string;
  };
  expect(recorded.argv).toEqual([
    "install",
    "-g",
    "--no-force",
    "--ignore-scripts",
    "@opum-ai/tasks@9.9.9",
  ]);
  const normalizedCwd = realpathSync(recorded.cwd).toLowerCase();
  expect(normalizedCwd).toBe(realpathSync(repoRoot).toLowerCase());
  expect(normalizedCwd).not.toBe(realpathSync(hostile).toLowerCase());
});

/** A Node installation's npm.cmd whose npm says where its global folder is. */
function npmInstallation(prefix: string, answer: "prefix script" | "older npm" | "failure") {
  const dir = fixtureDir();
  const shim = join(dir, "npm.cmd");
  writeFileSync(shim, NPM_CMD);
  const bundled = writeEntry(dir, "node_modules/npm/bin/npm-cli.js");
  const say = `process.stdout.write(${JSON.stringify(prefix)} + "\\n");\n`;
  if (answer === "older npm")
    writeFileSync(bundled, `if (process.argv.slice(2).join(" ") === "prefix -g") ${say}`);
  else
    writeFileSync(
      join(dirname(bundled), "npm-prefix.js"),
      answer === "failure" ? `${say}process.exitCode = 1;\n` : say,
    );
  return { shim, bundled };
}

test("npm.cmd starts the npm of the global folder first, then Node's own", () => {
  const upgraded = fixtureDir();
  const global = writeEntry(upgraded, "node_modules/npm/bin/npm-cli.js");
  for (const answer of ["prefix script", "older npm"] as const) {
    const { shim } = npmInstallation(upgraded, answer);
    expect(planLaunch(shim, ["a b"], WIN).argv).toEqual([global, "a b"]);
    const none = npmInstallation(fixtureDir(), answer);
    expect(planLaunch(none.shim, ["a b"], WIN).argv).toEqual([none.bundled, "a b"]);
  }
  const failed = npmInstallation(upgraded, "failure");
  expect(planLaunch(failed.shim, ["a b"], WIN).argv).toEqual([failed.bundled, "a b"]);
});

test("npm from the global folder is refused when that folder is in the project", () => {
  const project = fixtureDir();
  writeEntry(project, "prefix", "node_modules/npm/bin/npm-cli.js");
  const { shim } = npmInstallation(join(project, "prefix"), "prefix script");
  const env = { ...WIN, startFolder: project, home: fixtureDir() };
  const words = `npm's global folder lies inside the project folder you are in:\n  ${join(project, "prefix")}\nRun the command again from another folder, for example your home folder.`;
  expect(() => planLaunch(shim, SAFE, env)).toThrow(words);

  // `opum add`, `update` and `list` say the same, with what to do next.
  const found = detectManager({
    ...env,
    packageRoot: fixtureDir(),
    path: dirname(shim),
    pathExt: ".cmd",
  });
  expect(found).toMatchObject({ ok: false, kind: "unreadable" });
  let said = "";
  const io = { stdout: { write: () => {} }, stderr: { write: (chunk: string) => void (said += chunk) } };
  const deps = { ...realInstallerDeps({ packageRoot: project }), detect: () => found };
  expect(addModule("context", io, deps)).toBe(6);
  expect(said).toBe(`opum: ${words}\n`);
  said = "";
  listInstalled(io, deps);
  expect(said).toEndWith(`: ${words}\n`);
});

test("started in the home folder, the npm of AppData\\Roaming\\npm below it runs", () => {
  const home = fixtureDir();
  const prefix = join(home, "AppData", "Roaming", "npm");
  writeFileSync(
    writeEntry(prefix, "node_modules/npm/bin/npm-cli.js"),
    'process.stdout.write("global npm " + process.argv.slice(2).join(" "));\n',
  );
  const { shim } = npmInstallation(prefix, "prefix script");
  const env = { ...WIN, startFolder: home, home };
  const plan = planLaunch(shim, ["root", "-g"], env);
  const result = startProgram(plan.file, plan.argv, { cwd: home }, env);
  expect(result.stdout).toBe("global npm root -g");
});

/** The file cmd-shim writes for a program it starts itself. */
const EXE_CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\x\\bin\\claude.exe"   %*',
  "",
].join("\n");

for (const [ending, convert] of BOTH_ENDINGS) {
  test(`a shim to an .exe starts the .exe itself, also in a folder with & (${ending})`, () => {
    for (const folder of ["plain", "R&D"]) {
      const dir = join(fixtureDir(), folder);
      const exe = writeEntry(dir, "node_modules/x/bin/claude.exe");
      writeFileSync(join(dir, "claude.cmd"), convert(EXE_CMD));
      expect(planLaunch(join(dir, "claude.cmd"), HOSTILE, WIN)).toEqual({ file: exe, argv: HOSTILE });
    }
  });
}

test("in a folder with &, a shim that can't be read for certain is refused, never given to cmd.exe", () => {
  const unsure = [
    EXE_CMD.replace('"   %*', '" --flag %*'),
    EXE_CMD.replace("SETLOCAL\n", "SETLOCAL\nSET X=1\n"),
    `${EXE_CMD}ECHO more\n`,
    EXE_CMD.replace("claude.exe", "missing.exe"),
    EXE_CMD.replace("%dp0%\\node_modules", "%dp0%\\..\\..\\node_modules"),
  ];
  for (const [folder, safe] of [["R&D", false], ["plain", true]] as const) {
    const root = join(fixtureDir(), "a", "b");
    const shim = join(root, folder, "claude.cmd");
    writeEntry(root, "..", "node_modules/x/bin/claude.exe");
    writeEntry(root, folder, "node_modules/x/bin/claude.exe");
    for (const body of unsure) {
      writeFileSync(shim, body);
      if (safe) expect(planLaunch(shim, SAFE, WIN).file).toBe("cmd.exe");
      else expect(() => planLaunch(shim, SAFE, WIN)).toThrow("has an & in its name");
    }
  }
});

windowsTest("on Windows, a shim's .exe in a folder with & really starts, with its arguments", () => {
  const dir = join(fixtureDir(), "R&D");
  const exe = join(dir, "node_modules", "x", "bin", "claude.exe");
  mkdirSync(dirname(exe), { recursive: true });
  copyFileSync(findExecutable("node") as string, exe);
  writeFileSync(join(dir, "claude.cmd"), EXE_CMD.replace(/\n/g, "\r\n"));
  const script = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
  const plan = planLaunch(join(dir, "claude.cmd"), ["-e", script, ...HOSTILE]);
  const result = startProgram(plan.file, plan.argv, {}, {});
  expect(JSON.parse(result.stdout)).toEqual(HOSTILE);
});

test("npm is asked once per shim, in the shim's folder, and the last line counts", () => {
  const upgraded = fixtureDir();
  const global = writeEntry(upgraded, "node_modules/npm/bin/npm-cli.js");
  const { shim, bundled } = npmInstallation(upgraded, "prefix script");
  const asked = join(dirname(shim), "asked");
  writeFileSync(
    join(dirname(bundled), "npm-prefix.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(asked)}, process.cwd() + "\\n");
process.stdout.write("npm warn something\\n" + ${JSON.stringify(upgraded)} + "\\n");\n`,
  );
  for (let times = 0; times < 2; times++)
    expect(planLaunch(shim, ["a b"], WIN).argv).toEqual([global, "a b"]);
  expect(readFileSync(asked, "utf8").trim().split("\n").map((line) => realpathSync.native(line)))
    .toEqual([realpathSync.native(dirname(shim))]);
});

test("npx.cmd starts the npx of the global folder", () => {
  const upgraded = fixtureDir();
  const global = writeEntry(upgraded, "node_modules/npm/bin/npx-cli.js");
  const { shim } = npmInstallation(upgraded, "prefix script");
  const npx = join(dirname(shim), "npx.cmd");
  writeFileSync(npx, NPM_CMD.replace(/NPM_CLI/g, "NPX_CLI"));
  writeEntry(dirname(shim), "node_modules/npm/bin/npx-cli.js");
  expect(planLaunch(npx, ["a b"], WIN).argv).toEqual([global, "a b"]);
});

test("a global folder that isn't an absolute path is not used", () => {
  const upgraded = fixtureDir();
  writeEntry(upgraded, "node_modules/npm/bin/npm-cli.js");
  const { shim, bundled } = npmInstallation(basename(upgraded), "prefix script");
  const before = process.cwd();
  process.chdir(dirname(upgraded));
  try {
    expect(planLaunch(shim, ["a b"], WIN).argv).toEqual([bundled, "a b"]);
  } finally {
    process.chdir(before);
  }
});

test("a query that hangs is ended, and Node's own npm is used", () => {
  const upgraded = fixtureDir();
  writeEntry(upgraded, "node_modules/npm/bin/npm-cli.js");
  const { shim, bundled } = npmInstallation(upgraded, "prefix script");
  writeFileSync(
    join(dirname(bundled), "npm-prefix.js"),
    `setTimeout(() => process.stdout.write(${JSON.stringify(upgraded)}), 15_000);\n`,
  );
  const before = Date.now();
  expect(planLaunch(shim, ["a b"], WIN).argv).toEqual([bundled, "a b"]);
  expect(Date.now() - before).toBeLessThan(12_000);
}, 40_000);

test("the installer's starts judge the global npm by their own start folder and home", () => {
  const home = fixtureDir();
  const prefix = join(home, "AppData", "Roaming", "npm");
  writeFileSync(
    writeEntry(prefix, "node_modules/npm/bin/npm-cli.js"),
    'process.stdout.write("global npm");\n',
  );
  const { shim } = npmInstallation(prefix, "prefix script");
  const env = { packageRoot: home, path: dirname(shim), pathExt: ".cmd", platform: "win32" as const, home };
  expect(runManager("npm", ["root", "-g"], { ...env, startFolder: home }).stdout).toBe("global npm");
  const inside = runManager("npm", ["root", "-g"], { ...env, startFolder: join(home, "AppData") });
  expect(inside.stderr).toStartWith("opum: npm's global folder lies inside the project folder");
});
