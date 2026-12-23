import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import {
  parseNpmShimEntry,
  planLaunch,
} from "../src/launcher/presence.js";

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
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%~dp0${target}" %*`,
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

test("planLaunch falls back to escaped cmd.exe when a shim's %~dp0 target does not exist", () => {
  const dir = fixtureDir();
  const shim = join(dir, "opum-broken.cmd");
  writeFileSync(shim, npmShim("missing.js"));
  const plan = planLaunch(shim, ["a&b"], {
    platform: "win32",
    comspec: "cmd.exe",
    execPath: "node",
  });
  // No resolvable JS entry -> option (b): cmd.exe with a pre-escaped line.
  expect(plan.file).toBe("cmd.exe");
  expect(plan.windowsVerbatimArguments).toBe(true);
  expect(plan.argv.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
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

runTest("Windows raw .cmd (option b): escaped argv cannot inject", () => {
  expect(planLaunch("/usr/bin/opum-x", ["a&b"], { platform: "darwin" }).file).toBe(
    "/usr/bin/opum-x",
  );
  if (!isWindows) return;

  const dir = fixtureDir();
  writeStubJs(dir);
  writeRawWindowsCmd(dir, "opum-raw");
  const out = join(dir, "argv.json");
  const marker = join(dir, "INJECTED.txt");
  const malicious = `x & echo INJECTED> "${marker}"`;
  const { plain, args } = hazardousArgs();
  const input = [...args, malicious];

  const result = runBin(dir, ["raw", ...input], {
    OPUM_STUB_OUT: out,
    OPUM_STUB_CODE: "0",
  });
  expect(result.status).toBe(0);
  const recorded = JSON.parse(readFileSync(out, "utf8")) as string[];

  // No argument was split on & | < > and none ran: the argument count is intact
  // and the injected echo never created its marker (calc-style injection).
  expect(recorded).toHaveLength(input.length);
  expect(existsSync(marker)).toBe(false);
  // Positive control and variable syntax arrive literally, not expanded.
  expect(recorded).toContain(plain);
  expect(recorded).toContain("a b");
  expect(recorded).toContain("%PATH%");
  expect(recorded).toContain("%~dp0");
});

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
    "--ignore-scripts",
    "@opum-ai/tasks@9.9.9",
  ]);
  const normalizedCwd = realpathSync(recorded.cwd).toLowerCase();
  expect(normalizedCwd).toBe(realpathSync(repoRoot).toLowerCase());
  expect(normalizedCwd).not.toBe(realpathSync(hostile).toLowerCase());
});
