import { expect, test } from "bun:test";

import { main, type LauncherDeps } from "../src/cli.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import type { InstallerDeps } from "../src/installer/install.js";
import type { ManagerRunResult, PackageManager } from "../src/installer/package-manager.js";

/**
 * OCORE-65 (OCORE-64 review N1 and N3).
 *
 * N1: a one-member version-line group (tracker) has no pair-mate, so its
 * `opum add` refusal no longer says "install the pair-mate first" and keeps
 * only the reason-keyed wait wording, matching the `opum update` refusal
 * (opum-doc ruling A, 2026-12-18). The Context/Tasks pair keeps its pair-mate
 * advice as a positive control.
 *
 * N3: `opum add context` with tracker installed never locks to tracker's
 * version — tracker is never a pair-mate; `mateOf` matches only within one
 * version-line group.
 */

const CONTEXT = "@opum-ai/context";
const TASKS = "@opum-ai/tasks";
const TRACKER = "@opum-ai/tracker";

function memoryIo() {
  const state = { out: "", err: "" };
  return {
    state,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
}

function fakeLauncher(overrides: Partial<LauncherDeps> = {}): LauncherDeps {
  return {
    resolve: () => null,
    detect: () => null,
    list: () => [],
    run: () => ({ status: 0, signal: null }),
    rethrowSignal: () => 143,
    ...overrides,
  };
}

interface FakeConfig {
  installed?: Record<string, string>;
  latest?: Record<string, { version: string; deprecated?: boolean }>;
  versions?: Record<string, { deprecated?: boolean } | null>;
}

function fakeInstaller(
  config: FakeConfig = {},
): InstallerDeps & { runs: { manager: PackageManager; args: readonly string[] }[] } {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  return {
    runs,
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: (manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager, args });
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (_manager: PackageManager, pkg: string, version?: string) => {
      if (version !== undefined) {
        const entry = config.versions?.[`${pkg}@${version}`];
        if (entry === null) return null;
        if (entry !== undefined) return { version, deprecated: entry.deprecated === true };
        return { version, deprecated: false };
      }
      const latest = config.latest?.[pkg];
      return latest === undefined
        ? null
        : { version: latest.version, deprecated: latest.deprecated === true };
    },
    installedVersion: (_manager: PackageManager, pkg: string) => config.installed?.[pkg] ?? null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
}

test("opum add tracker below floor drops the pair-mate clause and keeps the wait wording", () => {
  // With nothing installed, and again with Context/Tasks installed at another
  // version: neither is a mate to tracker, so the refusal is the same.
  for (const installed of [{}, { [CONTEXT]: "1.4.0", [TASKS]: "1.4.0" }]) {
    const io = memoryIo();
    const d = fakeInstaller({ installed, latest: { [TRACKER]: { version: "0.0.0" } } });
    expect(main(["add", "tracker"], io, fakeLauncher(), d)).toBe(exitCodes.validationOrDrift);
    expect(exitCodes.validationOrDrift).toBe(6);
    expect(d.runs).toEqual([]);
    expect(io.state.err).toBe(
      `opum: refusing to install ${TRACKER}@0.0.0: it is below 1.0.0, so it is not a release (0.0.0 is only the name reservation). Instead, wait for a 1.x release. Nothing was installed.\n`,
    );
    expect(io.state.err).not.toContain("pair-mate");
    expect(io.state.err).not.toContain("update context");
  }
});

test("opum add tracker deprecated refusal keeps the reason-keyed wait wording", () => {
  const io = memoryIo();
  const d = fakeInstaller({ latest: { [TRACKER]: { version: "1.2.3", deprecated: true } } });
  expect(main(["add", "tracker"], io, fakeLauncher(), d)).toBe(6);
  expect(d.runs).toEqual([]);
  expect(io.state.err).toBe(
    `opum: refusing to install ${TRACKER}@1.2.3: the registry marks it deprecated. Instead, wait for a release the registry does not mark deprecated. Nothing was installed.\n`,
  );
  expect(io.state.err).not.toContain("pair-mate");
  expect(io.state.err).not.toContain("1.x release");
});

test("the Context/Tasks pair refusal keeps its pair-mate advice (positive control)", () => {
  // Context's mate is Tasks; with Tasks not installed there is still a mate to
  // name, so the pair wording stands for both refusal reasons.
  const below = memoryIo();
  const belowDeps = fakeInstaller({ latest: { [CONTEXT]: { version: "0.0.0" } } });
  expect(main(["add", "context"], below, fakeLauncher(), belowDeps)).toBe(6);
  expect(belowDeps.runs).toEqual([]);
  expect(below.state.err).toContain("install the pair-mate first, or wait for a 1.x release");

  const deprecated = memoryIo();
  const deprecatedDeps = fakeInstaller({
    latest: { [TASKS]: { version: "1.2.3", deprecated: true } },
  });
  expect(main(["add", "tasks"], deprecated, fakeLauncher(), deprecatedDeps)).toBe(6);
  expect(deprecatedDeps.runs).toEqual([]);
  expect(deprecated.state.err).toContain(
    "install the pair-mate first, or wait for a release the registry does not mark deprecated",
  );
});

test("opum add context with tracker installed never locks to tracker's version", () => {
  // Tracker alone installed at 2.3.4: Context resolves the registry latest,
  // never tracker's version.
  const latest = memoryIo();
  const latestDeps = fakeInstaller({
    installed: { [TRACKER]: "2.3.4" },
    latest: { [CONTEXT]: { version: "1.5.0" } },
  });
  expect(main(["add", "context"], latest, fakeLauncher(), latestDeps)).toBe(0);
  expect(latestDeps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${CONTEXT}@1.5.0`] },
  ]);

  // Tracker at 2.3.4 and Tasks at 1.4.0: Context locks to Tasks' installed
  // version — never tracker's.
  const paired = memoryIo();
  const pairedDeps = fakeInstaller({
    installed: { [TRACKER]: "2.3.4", [TASKS]: "1.4.0" },
    latest: { [CONTEXT]: { version: "1.5.0" } },
  });
  expect(main(["add", "context"], paired, fakeLauncher(), pairedDeps)).toBe(0);
  expect(pairedDeps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${CONTEXT}@1.4.0`] },
  ]);
  expect(pairedDeps.runs[0]?.args).not.toContain(`${CONTEXT}@2.3.4`);

  // The converse: Tasks with tracker installed and no Context resolves the
  // registry latest, never tracker's version.
  const tasks = memoryIo();
  const tasksDeps = fakeInstaller({
    installed: { [TRACKER]: "2.3.4" },
    latest: { [TASKS]: { version: "1.5.0" } },
  });
  expect(main(["add", "tasks"], tasks, fakeLauncher(), tasksDeps)).toBe(0);
  expect(tasksDeps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TASKS}@1.5.0`] },
  ]);
});
