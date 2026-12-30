import { expect, test } from "bun:test";

import {
  addModule,
  parseVersionInfo,
  trimTrailingNewline,
  updateAll,
  type InstallerDeps,
} from "../src/installer/install.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import type { ManagerRunResult, PackageManager } from "../src/installer/package-manager.js";

/**
 * OCORE-74. npm 12 prints the answer of `npm view ... --json` as a one-entry
 * JSON list: the same object (both fields) or bare string (version only) that
 * npm 9-11 printed. parseVersionInfo read every list as unreadable, so `opum
 * add` and `opum update` always exited 1 on npm 12. Exactly one entry is read
 * as that entry; every other list shape stays unreadable (null).
 */

const io = () => {
  const state = { out: "", err: "" };
  return {
    state,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
};

// The measured answers, each followed by one newline.
const NPM12_BOTH =
  '[\n  {\n    "version": "0.0.0",\n    "deprecated": "not released yet; install @opum-ai/lore"\n  }\n]\n';
const NPM12_VERSION_ONLY = '[\n  "0.15.1"\n]\n';
const NPM11_BOTH =
  '{\n  "version": "0.0.0",\n  "deprecated": "not released yet; install @opum-ai/lore"\n}\n';
const NPM11_VERSION_ONLY = '"0.15.1"\n';

test("the parser reads npm 12's one-entry list as its entry, and keeps npm 9-11's shapes", () => {
  expect(parseVersionInfo(NPM12_BOTH)).toEqual({ version: "0.0.0", deprecated: true });
  expect(parseVersionInfo(NPM12_VERSION_ONLY)).toEqual({ version: "0.15.1", deprecated: false });
  expect(parseVersionInfo(NPM11_BOTH)).toEqual({ version: "0.0.0", deprecated: true });
  expect(parseVersionInfo(NPM11_VERSION_ONLY)).toEqual({ version: "0.15.1", deprecated: false });

  // Trimmed text (what realInstallerDeps hands the parser) reads the same.
  expect(parseVersionInfo(trimTrailingNewline(NPM12_BOTH))).toEqual({ version: "0.0.0", deprecated: true });
  expect(parseVersionInfo(trimTrailingNewline(NPM12_VERSION_ONLY))).toEqual({ version: "0.15.1", deprecated: false });

  // One-entry lists with ordinary entries keep the exact-version and
  // deprecation rules unchanged.
  expect(parseVersionInfo('["1.0.0"]')).toEqual({ version: "1.0.0", deprecated: false });
  expect(parseVersionInfo('[{"version":"1.0.0"}]')).toEqual({ version: "1.0.0", deprecated: false });
  expect(parseVersionInfo('[{"version":"1.0.0","deprecated":"use 2.x"}]')).toEqual({
    version: "1.0.0",
    deprecated: true,
  });
  expect(parseVersionInfo('[{"version":"1.0.0","deprecated":""}]')).toEqual({
    version: "1.0.0",
    deprecated: false,
  });
});

test("every list shape other than one valid entry stays unreadable", () => {
  const unreadable = [
    "[]",
    "[ ]",
    '["1.0.0","1.0.0"]',
    '[{"version":"1.0.0"},{"version":"1.0.0"}]',
    '["1.0.0",{"version":"1.0.0"}]',
    '[["1.0.0"]]',
    '[[{"version":"1.0.0"}]]',
    "[[]]",
    "[null]",
    "[0]",
    "[42]",
    "[true]",
    '["latest"]',
    '[{"version":"latest"}]',
    '[{"deprecated":"use 2.x"}]',
    '[{"version":7}]',
    "[{}]",
    // The pre-OCORE-74 unreadable shapes stay unreadable.
    "",
    "1.2.3",
    "not json",
    "null",
    '{"deprecated":"x"}',
    '{"version":"latest"}',
    '{"version":7}',
  ];
  for (const text of unreadable) expect(parseVersionInfo(text), JSON.stringify(text)).toBeNull();
});

const CONTEXT = "@opum-ai/context";
const TASKS = "@opum-ai/tasks";

/**
 * An installer seam whose versionInfo reads raw manager stdout the way
 * realInstallerDeps does: strip one trailing newline, then parseVersionInfo.
 */
function depsFromStdout(
  config: { installed?: Record<string, string>; stdout?: Record<string, string> } = {},
): InstallerDeps & { runs: { manager: PackageManager; args: readonly string[] }[] } {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  return {
    runs,
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: (_manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager: "npm", args });
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (_manager: PackageManager, pkg: string) => {
      const stdout = config.stdout?.[pkg];
      return stdout === undefined ? null : parseVersionInfo(trimTrailingNewline(stdout));
    },
    installedVersion: (_manager: PackageManager, pkg: string) => config.installed?.[pkg] ?? null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
}

test("opum add reads npm 12's answers: 1.0.0 installs, 0.0.0 and deprecated refuse exit 6, two entries exit 1", () => {
  // A good 1.0.0 delivered as npm 12's one-entry string list installs.
  const ok = io();
  const good = depsFromStdout({ stdout: { [TASKS]: '[\n  "1.0.0"\n]\n' } });
  expect(addModule("tasks", ok, good)).toBe(0);
  expect(good.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TASKS}@1.0.0`] },
  ]);

  // The same good version as a one-entry object list also installs.
  const okObj = io();
  const goodObj = depsFromStdout({ stdout: { [TASKS]: '[\n  {\n    "version": "1.0.0"\n  }\n]\n' } });
  expect(addModule("tasks", okObj, goodObj)).toBe(0);
  expect(goodObj.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TASKS}@1.0.0`] },
  ]);

  // The measured npm 12 0.0.0 answer refuses below the floor with exit 6.
  const stub = io();
  const below = depsFromStdout({ stdout: { [TASKS]: NPM12_BOTH } });
  expect(addModule("tasks", stub, below)).toBe(exitCodes.validationOrDrift);
  expect(exitCodes.validationOrDrift).toBe(6);
  expect(below.runs).toEqual([]);
  expect(stub.state.err).toContain("below 1.0.0");

  // A deprecated 1.0.0 as a one-entry object list refuses with exit 6.
  const dep = io();
  const deprecated = depsFromStdout({
    stdout: { [TASKS]: '[\n  {\n    "version": "1.0.0",\n    "deprecated": "use 2.x"\n  }\n]\n' },
  });
  expect(addModule("tasks", dep, deprecated)).toBe(6);
  expect(deprecated.runs).toEqual([]);
  expect(dep.state.err).toContain("deprecated");

  // Two entries in the list are unreadable: exit 1, nothing installed.
  const two = io();
  const ambiguous = depsFromStdout({ stdout: { [TASKS]: '[\n  "1.0.0",\n  "1.0.1"\n]\n' } });
  expect(addModule("tasks", two, ambiguous)).toBe(1);
  expect(ambiguous.runs).toEqual([]);
  expect(two.state.err).toContain("could not read a registry version");
});

test("opum update reads npm 12's answers for both pair members", () => {
  const installed = { [CONTEXT]: "1.0.0", [TASKS]: "1.0.0" };
  const pairStdout = (text: string) => ({ [CONTEXT]: text, [TASKS]: text });

  // A good 1.0.0 one-entry list moves the pair in one invocation.
  const ok = io();
  const good = depsFromStdout({ installed, stdout: pairStdout('[\n  "1.0.0"\n]\n') });
  expect(updateAll(ok, good)).toBe(0);
  expect(good.runs).toEqual([
    {
      manager: "npm",
      args: ["install", "-g", "--no-force", "--ignore-scripts", `${CONTEXT}@1.0.0`, `${TASKS}@1.0.0`, "--fetch-timeout=120000", "--fetch-retries=1"],
    },
  ]);

  // npm 12's 0.0.0 answer refuses exit 6 before any install.
  const stub = io();
  const below = depsFromStdout({ installed, stdout: pairStdout(NPM12_BOTH) });
  expect(updateAll(stub, below)).toBe(6);
  expect(below.runs).toEqual([]);
  expect(stub.state.err).toContain("below 1.0.0");

  // A deprecated 1.0.0 one-entry object list refuses exit 6 before any install.
  const dep = io();
  const deprecated = depsFromStdout({
    installed,
    stdout: pairStdout('[\n  {\n    "version": "1.0.0",\n    "deprecated": "use 2.x"\n  }\n]\n'),
  });
  expect(updateAll(dep, deprecated)).toBe(6);
  expect(deprecated.runs).toEqual([]);
  expect(dep.state.err).toContain("deprecated");

  // Two entries refuse exit 1 with nothing installed.
  const two = io();
  const ambiguous = depsFromStdout({
    installed,
    stdout: pairStdout('[\n  "1.0.0",\n  "1.0.1"\n]\n'),
  });
  expect(updateAll(two, ambiguous)).toBe(1);
  expect(ambiguous.runs).toEqual([]);
  expect(two.state.err).toContain("could not read a registry version");
});
