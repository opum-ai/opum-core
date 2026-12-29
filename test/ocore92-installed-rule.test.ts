/** "Installed" means each command is there and answers `--version` with the installed version. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { answeringVersion } from "../src/installer/commands-answer.js";
import { realInstallerDeps } from "../src/installer/install.js";
import { realProbe } from "../src/setup/checks.js";

const windows = process.platform === "win32";
const NAME = "@opum-ai/tasks";

let base: string;
let root: string;
let bin: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ocore92-rule-")));
  root = windows ? join(base, "node_modules") : join(base, "lib", "node_modules");
  bin = windows ? base : join(base, "bin");
  mkdirSync(join(root, "@opum-ai", "tasks"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "@opum-ai", "tasks", "package.json"), JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" } }));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A stand-in program, as the shim npm writes on this system. */
function program(folder: string, name: string, posix: string, cmd: string): void {
  const file = join(folder, windows ? `${name}.cmd` : name);
  writeFileSync(file, windows ? `@echo off\r\n${cmd}\r\n` : `#!/bin/sh\n${posix}\n`);
  chmodSync(file, 0o755);
}
const prints = (text: string): void => program(bin, "opum-tasks", `echo "${text}"`, `echo ${text}`);
const env = () => ({ packageRoot: base });
const whole = (): string | null => realProbe(env()).wholeVersion("npm", root, NAME);

/** What `opum update` is told, with a stand-in npm and a good command of the same name on PATH. */
function updateSees(): boolean {
  const tools = join(base, "tools");
  mkdirSync(tools, { recursive: true });
  program(tools, "npm", `echo "${root}"`, "");
  program(tools, "opum-tasks", "echo 1.0.2", "");
  return realInstallerDeps({ packageRoot: base, path: `${tools}${delimiter}/usr/bin${delimiter}/bin` }).answers("npm", NAME);
}

test("a command that prints the installed version counts, for setup and update too", () => {
  prints("1.0.2");
  expect(answeringVersion("npm", root, NAME, env())).toBe("1.0.2");
  expect(whole()).toBe("1.0.2");
  if (!windows) expect(updateSees()).toBeTrue();
});

describe("does not count", () => {
  const cases: [string, () => void][] = [
    ["a missing command", () => rmSync(join(bin, windows ? "opum-tasks.cmd" : "opum-tasks"), { force: true })],
    ["one that fails", () => program(bin, "opum-tasks", "echo 1.0.2; exit 1", "echo 1.0.2\r\nexit /b 1")],
    ["one that prints rubbish", () => prints("cannot find module")],
    ["one that prints more than the version", () => prints("opum-tasks 1.0.2")],
    ["one that prints another version", () => prints("1.0.0")],
  ];
  for (const [name, make] of cases)
    test(name, () => {
      make();
      expect(answeringVersion("npm", root, NAME, env())).toBeNull();
      expect(whole()).toBeNull();
      if (!windows) expect(updateSees()).toBeFalse();
    });

  test("one that hangs is ended at the limit", () => {
    program(bin, "opum-tasks", "exec /bin/sleep 30", "ping -n 30 127.0.0.1 >nul");
    const began = Date.now();
    expect(answeringVersion("npm", root, NAME, env(), 1_000)).toBeNull();
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 40_000);
});

test.skipIf(windows)("Bun's moved bin folder is asked of Bun", () => {
  const home = join(base, "bun");
  const modules = join(home, "install", "global", "node_modules");
  const moved = join(base, "moved");
  const tools = join(base, "bun-tools");
  for (const folder of [join(modules, "@opum-ai", "tasks"), moved, tools]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(modules, "@opum-ai", "tasks", "package.json"), JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" } }));
  program(moved, "opum-tasks", "echo 1.0.2", "");
  program(tools, "bun", `echo "${moved}"`, "");
  expect(answeringVersion("bun", modules, NAME, { packageRoot: base, path: tools })).toBe("1.0.2");
});
