/** "Installed" means each command is there and answers `--version` with the installed version. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { answeringVersion } from "../src/installer/commands-answer.js";
import { realInstallerDeps } from "../src/installer/install.js";
import { otherOpum, realProbe } from "../src/setup/checks.js";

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
// On Windows the command that hangs goes on for about 5 s after its limit and keeps the folder busy.
// Bun's rmSync doesn't wait for that itself, whatever maxRetries says.
afterAll(async () => {
  for (let left = 60; ; left -= 1) {
    try {
      rmSync(base, { recursive: true, force: true });
      return;
    } catch (error) {
      if (left === 0) throw error;
      await Bun.sleep(250);
    }
  }
}, 20_000);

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
    program(bin, "opum-tasks", "exec /bin/sleep 30", "ping -n 6 127.0.0.1 >nul");
    const began = Date.now();
    expect(answeringVersion("npm", root, NAME, env(), 1_000)).toBeNull();
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 40_000);
});

test.skipIf(windows)("Bun says where its commands are; where it can't, the files judge", () => {
  const home = join(base, "bun");
  const modules = join(home, "install", "global", "node_modules");
  const folder = join(modules, "@opum-ai", "tasks");
  const [usual, moved, tools] = [join(home, "bin"), join(base, "moved"), join(base, "bun-tools")] as const;
  for (const made of [folder, usual, moved, tools]) mkdirSync(made, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" } }));
  const asked = () => answeringVersion("bun", modules, NAME, { packageRoot: base, path: tools });
  program(tools, "bun", `echo "${moved}"`, "");
  // An old command left in the usual folder is not the one Bun runs.
  program(usual, "opum-tasks", "echo 1.0.0", "");
  program(moved, "opum-tasks", "echo 1.0.2", "");
  expect(asked()).toBe("1.0.2");
  rmSync(join(moved, "opum-tasks"));
  expect(asked()).toBeNull();
  program(tools, "bun", "exit 1", "");
  rmSync(join(usual, "opum-tasks"));
  expect(asked()).toBeNull(); // the entry file is missing
  writeFileSync(join(folder, "cli.js"), "");
  expect(asked()).toBe("1.0.2");
});

test.skipIf(windows)("Tracker is judged by its files where no Bun can start it, and by its answer where one can", () => {
  const folder = join(root, "@opum-ai", "tracker");
  const tools = join(base, "tracker-tools");
  mkdirSync(folder, { recursive: true });
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "1.0.0", bin: { "opum-tracker": "cli.js" } }));
  program(bin, "opum-tracker", "exit 6", "");
  const tracker = () => answeringVersion("npm", root, "@opum-ai/tracker", { packageRoot: base, path: tools });
  expect(tracker()).toBeNull(); // the entry file is missing
  writeFileSync(join(folder, "cli.js"), "");
  expect(tracker()).toBe("1.0.0"); // no Bun
  program(tools, "bun", "echo 1.2.0", "");
  expect(tracker()).toBe("1.0.0"); // too old a Bun
  program(tools, "bun", "echo 1.3.14", "");
  expect(tracker()).toBeNull();
  program(bin, "opum-tracker", "echo 1.0.0", "");
  expect(tracker()).toBe("1.0.0");
});

test.skipIf(windows)("only an opum of another version ahead in PATH is named, however this Core is reached", () => {
  const dir = (name: string): string => {
    mkdirSync(join(base, "path", name), { recursive: true });
    return join(base, "path", name);
  };
  const own = dir("own");
  program(own, "opum", "echo 1.0.3", "");
  const linked = dir("linked"); // npm's link, a linked npm folder, npx's .bin, Bun
  symlinkSync(join(own, "opum"), join(linked, "opum"));
  const shim = dir("shim"); // pnpm, Volta, asdf: a program of its own that starts ours
  program(shim, "opum", `exec "${join(own, "opum")}" "$@"`, "");
  const old = dir("old");
  program(old, "opum", "echo 0.9.0", "");
  const mute = dir("mute");
  program(mute, "opum", "exit 1", "");
  const found = (...path: string[]) =>
    otherOpum({ ...realProbe({ packageRoot: base, path: path.join(delimiter) }), coreVersion: () => "1.0.3" }, own);
  for (const path of [[own], [own, own], [linked, own], [shim, own], [own, old]]) expect(found(...path)).toBeNull();
  expect(found(old, own)).toEqual({ path: join(old, "opum"), folder: own });
  expect(found(mute, own)).toEqual({ path: join(mute, "opum"), folder: own });
});
