import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main, type LauncherDeps } from "../src/cli.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import {
  listInstalled,
  updateAll,
  type InstallerDeps,
} from "../src/installer/install.js";
import type { ManagerRunResult, PackageManager } from "../src/installer/package-manager.js";
import { detectModulePresence, type DetectedCommand } from "../src/launcher/presence.js";
import { KNOWN_MODULES } from "../src/modules/known-modules.js";

/**
 * OCORE-64: Opum Tracker joins KNOWN_MODULES as a singleton with no alias (id
 * tracker, command opum-tracker, packageName @opum-ai/tracker), ruled by
 * opum-doc (an ODOC-674 note, opum-ai/opum-doc#2452 at 930a9845). `pair` stays
 * required: the row gets `pair: "tracker"`, a one-member version-line group,
 * and every module stays in exactly one group. A one-member group's update
 * refusal names "module tracker@x.y.z", not "pair tracker@x.y.z".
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
  manager?: "npm" | "bun";
  installed?: Record<string, string>;
  latest?: Record<string, { version: string; deprecated?: boolean }>;
  versions?: Record<string, { deprecated?: boolean } | null>;
  onPath?: { command: string; path: string }[];
  detectPresence?: (id: string) => DetectedCommand | null;
}

function fakeInstaller(
  config: FakeConfig = {},
): InstallerDeps & { runs: { manager: PackageManager; args: readonly string[] }[] } {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  return {
    runs,
    detect: () => ({ ok: true, manager: config.manager ?? "npm" }),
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
    listOnPath: () => config.onPath ?? [],
    detectPresence: (id: string) => config.detectPresence?.(id) ?? null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
}

function stub(dir: string, name: string): void {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
}

test("KNOWN_MODULES carries the tracker row as a one-member version-line group with no legacy alias", () => {
  const tracker = KNOWN_MODULES.find((module) => module.id === "tracker");
  expect(tracker).toEqual({
    id: "tracker",
    command: "opum-tracker",
    packageName: TRACKER,
    pair: "tracker",
  });
  expect(tracker?.legacyCommand).toBeUndefined();

  // One-member group, and the existing pair is unchanged beside it.
  expect(KNOWN_MODULES.filter((module) => module.pair === "tracker").map((module) => module.id)).toEqual([
    "tracker",
  ]);
  expect(
    KNOWN_MODULES.filter((module) => module.pair === "context-tasks").map((module) => module.id),
  ).toEqual(["context", "tasks"]);

  // `pair` stays required: every module is in exactly one non-empty version-line group.
  expect(KNOWN_MODULES.every((module) => typeof module.pair === "string" && module.pair.length > 0)).toBe(
    true,
  );
});

test("tracker has no legacy alias: only opum-tracker is detected on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "opum-tracker-presence-"));
  const env = { path: dir, platform: "linux" as const };
  stub(dir, "tracker");
  expect(detectModulePresence("tracker", env)).toBeNull();
  stub(dir, "opum-tracker");
  expect(detectModulePresence("tracker", env)).toEqual({
    command: "opum-tracker",
    path: join(dir, "opum-tracker"),
    legacy: false,
  });
});

test("opum add tracker installs the registry latest pinned to an exact version with no pair-mate lock", () => {
  const one = memoryIo();
  const d = fakeInstaller({
    installed: { [CONTEXT]: "1.4.0", [TASKS]: "1.4.0" },
    latest: { [TRACKER]: { version: "2.3.4" } },
  });
  expect(main(["add", "tracker"], one, fakeLauncher(), d)).toBe(0);
  expect(d.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TRACKER}@2.3.4`] },
  ]);
  expect(one.state.err).toBe("");
});

test("opum add tracker refuses a below-floor or deprecated target with exit 6 and never runs the manager", () => {
  const below = memoryIo();
  const belowDeps = fakeInstaller({ latest: { [TRACKER]: { version: "0.0.0" } } });
  expect(main(["add", "tracker"], below, fakeLauncher(), belowDeps)).toBe(exitCodes.validationOrDrift);
  expect(exitCodes.validationOrDrift).toBe(6);
  expect(belowDeps.runs).toEqual([]);
  expect(below.state.err).toContain(`${TRACKER}@0.0.0`);
  expect(below.state.err).toContain("below 1.0.0");

  const deprecated = memoryIo();
  const deprecatedDeps = fakeInstaller({
    latest: { [TRACKER]: { version: "1.2.3", deprecated: true } },
  });
  expect(main(["add", "tracker"], deprecated, fakeLauncher(), deprecatedDeps)).toBe(6);
  expect(deprecatedDeps.runs).toEqual([]);
  expect(deprecated.state.err).toContain(`${TRACKER}@1.2.3`);
  expect(deprecated.state.err).toContain("deprecated");
});

test("opum update moves an installed tracker alone to its own latest and never with Context or Tasks", () => {
  const alone = memoryIo();
  const aloneDeps = fakeInstaller({
    installed: { [TRACKER]: "1.0.0" },
    latest: { [TRACKER]: { version: "2.0.0" } },
  });
  expect(main(["update"], alone, fakeLauncher(), aloneDeps)).toBe(0);
  expect(aloneDeps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TRACKER}@2.0.0`, "--fetch-timeout=120000", "--fetch-retries=1"] },
  ]);

  // With all three installed, Context and Tasks move in one invocation and
  // tracker in its own; tracker is never combined into the pair.
  const all = memoryIo();
  const allDeps = fakeInstaller({
    installed: { [CONTEXT]: "1.0.0", [TASKS]: "1.0.0", [TRACKER]: "1.0.0" },
    latest: {
      [CONTEXT]: { version: "2.0.0" },
      [TASKS]: { version: "2.0.0" },
      [TRACKER]: { version: "3.0.0" },
    },
  });
  expect(updateAll(all, allDeps)).toBe(0);
  expect(allDeps.runs).toEqual([
    {
      manager: "npm",
      args: ["install", "-g", "--no-force", "--ignore-scripts", `${CONTEXT}@2.0.0`, `${TASKS}@2.0.0`, "--fetch-timeout=120000", "--fetch-retries=1"],
    },
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TRACKER}@3.0.0`, "--fetch-timeout=120000", "--fetch-retries=1"] },
  ]);
});

test("update refusal for the one-member tracker group says module, not pair", () => {
  const below = memoryIo();
  const belowDeps = fakeInstaller({
    installed: { [TRACKER]: "1.0.0" },
    latest: { [TRACKER]: { version: "0.5.0" } },
  });
  expect(updateAll(below, belowDeps)).toBe(exitCodes.validationOrDrift);
  expect(belowDeps.runs).toEqual([]);
  expect(below.state.err).toContain("module tracker@0.5.0");
  expect(below.state.err).not.toContain("pair tracker");

  const deprecated = memoryIo();
  const deprecatedDeps = fakeInstaller({
    installed: { [TRACKER]: "1.0.0" },
    latest: { [TRACKER]: { version: "1.2.3", deprecated: true } },
  });
  expect(updateAll(deprecated, deprecatedDeps)).toBe(6);
  expect(deprecatedDeps.runs).toEqual([]);
  expect(deprecated.state.err).toContain("module tracker@1.2.3");
  expect(deprecated.state.err).not.toContain("pair tracker");

  // Positive control: the existing Context/Tasks pair keeps its pair wording.
  const pair = memoryIo();
  const pairDeps = fakeInstaller({
    installed: { [CONTEXT]: "1.0.0", [TASKS]: "1.0.0" },
    latest: { [CONTEXT]: { version: "0.5.0" }, [TASKS]: { version: "0.5.0" } },
  });
  expect(updateAll(pair, pairDeps)).toBe(6);
  expect(pair.state.err).toContain("pair context+tasks@0.5.0");
});

test("opum list shows the tracker row and treats opum-tracker as Core-known, not another opum-* command", () => {
  const installedIo = memoryIo();
  const installed = fakeInstaller({
    installed: { [TRACKER]: "2.0.0" },
    onPath: [{ command: "opum-tracker", path: "/bin/opum-tracker" }],
  });
  expect(main(["list"], installedIo, fakeLauncher(), installed)).toBe(0);
  expect(installedIo.state.out).toContain("tracker (opum-tracker)  2.0.0");
  expect(installedIo.state.out).not.toContain("Other opum-* commands on PATH:");
  expect(installedIo.state.out).not.toContain("opum-tracker  /bin/opum-tracker");

  const absentIo = memoryIo();
  expect(listInstalled(absentIo, fakeInstaller())).toBe(0);
  expect(absentIo.state.out).toContain("tracker (opum-tracker)  not installed");
});

test("bare opum lists the tracker row and does not treat opum-tracker as another opum-* command", () => {
  const detected = memoryIo();
  const launcher = fakeLauncher({
    detect: (name) =>
      name === "tracker"
        ? ({ command: "opum-tracker", path: "/bin/opum-tracker", legacy: false } satisfies DetectedCommand)
        : null,
    list: () => [{ command: "opum-tracker", path: "/bin/opum-tracker" }],
  });
  expect(main([], detected, launcher)).toBe(0);
  expect(detected.state.out).toContain("tracker (opum-tracker)  /bin/opum-tracker");
  expect(detected.state.out).not.toContain("Other opum-* commands on PATH:");

  const absent = memoryIo();
  expect(main([], absent, fakeLauncher())).toBe(0);
  expect(absent.state.out).toContain("tracker (opum-tracker)  not installed");
});
