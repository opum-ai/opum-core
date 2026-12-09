import { expect, test } from "bun:test";

import {
  acceptedSet,
  addModule,
  isExactVersion,
  listInstalled,
  trimTrailingNewline,
  updateAll,
  type InstallerDeps,
  type InstallerIo,
} from "../src/installer/install.js";
import type {
  ManagerRunResult,
  PackageManager,
} from "../src/installer/package-manager.js";
import type { DetectedCommand, ResolvedCommand } from "../src/launcher/presence.js";

/**
 * OCORE-6 installer behaviour against a fake global prefix and package-manager
 * shim, so nothing here touches the machine's real npm state (AC4). The real
 * manager invocation (shell-free, Windows .cmd safe) is proven separately by
 * the windows-latest e2e in test/launcher-dispatch.test.ts.
 */

function memoryIo(): InstallerIo & { out: string; err: string } {
  const io = {
    out: "",
    err: "",
    stdout: { write: (chunk: string) => void (io.out += chunk) },
    stderr: { write: (chunk: string) => void (io.err += chunk) },
  };
  return io;
}

interface FakeConfig {
  manager?: PackageManager;
  installed?: Record<string, string>;
  latest?: Record<string, string>;
  onPath?: ResolvedCommand[];
  legacy?: Record<string, DetectedCommand | null>;
  runStatus?: number;
}

function fakeDeps(
  config: FakeConfig = {},
): InstallerDeps & { runs: { manager: PackageManager; args: readonly string[] }[] } {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  return {
    runs,
    detect: () => config.manager ?? "npm",
    globalRoot: () => "/fake/global",
    run: (manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager, args });
      return { status: config.runStatus ?? 0, stdout: "", stderr: "" };
    },
    latestVersion: (_manager: PackageManager, pkg: string) => config.latest?.[pkg] ?? null,
    installedVersion: (_manager: PackageManager, pkg: string) => config.installed?.[pkg] ?? null,
    listOnPath: () => config.onPath ?? [],
    detectPresence: (id: string) => config.legacy?.[id] ?? null,
  };
}

test("the accepted set names exactly context and tasks", () => {
  expect(acceptedSet()).toBe("context, tasks");
});

const VALID_VERSIONS = [
  "1.0.0",
  "0.0.0",
  "10.20.30",
  "1.0.0-rc.1",
  "1.0.0+build.5",
  "2.3.4-beta.2+build",
];

const INVALID_VERSIONS = [
  "latest",
  "^1.0.0",
  "~1.0.0",
  "1.0.0 --foo",
  "file:../x",
  "https://x",
  "1.0.0&calc",
  "",
  "1.0.0\n",
  "v1.0.0",
  "1.0",
  "1.0.0 ",
];

test("isExactVersion accepts exact and prerelease versions", () => {
  for (const version of VALID_VERSIONS) {
    expect({ version, ok: isExactVersion(version) }).toEqual({ version, ok: true });
  }
});

test("isExactVersion rejects tags, ranges, URLs and metacharacters", () => {
  for (const version of INVALID_VERSIONS) {
    expect({ version, ok: isExactVersion(version) }).toEqual({ version, ok: false });
  }
});

test("trimTrailingNewline strips one trailing newline and nothing else", () => {
  expect(trimTrailingNewline("1.2.3\n")).toBe("1.2.3");
  expect(trimTrailingNewline("1.2.3\r\n")).toBe("1.2.3");
  expect(trimTrailingNewline("1.2.3")).toBe("1.2.3");
  expect(trimTrailingNewline("1.2.3 ")).toBe("1.2.3 ");
  expect(trimTrailingNewline("1.2.3\n\n")).toBe("1.2.3\n");
});

test("opum add refuses an invalid registry version and never runs the manager", () => {
  for (const bad of INVALID_VERSIONS) {
    const io = memoryIo();
    const deps = fakeDeps({ latest: { "@opum-ai/tasks": bad } });
    expect(addModule("tasks", io, deps)).toBe(1);
    expect(deps.runs).toEqual([]);
    expect(io.err).toContain(JSON.stringify(bad));
  }
});

test("opum add refuses an invalid mate version rather than falling back to latest", () => {
  for (const bad of INVALID_VERSIONS) {
    const io = memoryIo();
    const deps = fakeDeps({
      installed: { "@opum-ai/context": bad },
      latest: { "@opum-ai/tasks": "9.9.9" },
    });
    expect(addModule("tasks", io, deps)).toBe(1);
    expect(deps.runs).toEqual([]);
    expect(io.err).toContain(JSON.stringify(bad));
  }
});

test("opum update refuses an invalid registry version and never runs the manager", () => {
  for (const bad of INVALID_VERSIONS) {
    const io = memoryIo();
    const deps = fakeDeps({
      installed: { "@opum-ai/context": "1.0.0", "@opum-ai/tasks": "1.0.0" },
      latest: { "@opum-ai/context": "2.0.0", "@opum-ai/tasks": bad },
    });
    expect(updateAll(io, deps)).toBe(1);
    expect(deps.runs).toEqual([]);
    expect(io.err).toContain(JSON.stringify(bad));
  }
});

test("opum add rejects an unknown module and installs nothing (AC1)", () => {
  const io = memoryIo();
  const deps = fakeDeps();
  expect(addModule("nope", io, deps)).toBe(1);
  expect(io.err).toContain("accepted modules: context, tasks");
  expect(deps.runs).toEqual([]);
});

test("opum add installs the registry latest with --ignore-scripts when no mate is present", () => {
  const io = memoryIo();
  const deps = fakeDeps({ latest: { "@opum-ai/tasks": "1.2.3" } });
  expect(addModule("tasks", io, deps)).toBe(0);
  expect(deps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--ignore-scripts", "@opum-ai/tasks@1.2.3"] },
  ]);
});

test("opum add pair-locks to the mate's exact version when the mate is installed (Q3 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    installed: { "@opum-ai/context": "1.4.0" },
    latest: { "@opum-ai/tasks": "9.9.9" },
  });
  expect(addModule("tasks", io, deps)).toBe(0);
  expect(deps.runs[0]?.args).toContain("@opum-ai/tasks@1.4.0");
  expect(deps.runs[0]?.args).not.toContain("@opum-ai/tasks@9.9.9");
});

test("--ignore-scripts is in the built command for every package manager (Q5 A)", () => {
  for (const manager of ["npm", "bun", "pnpm"] as const) {
    const deps = fakeDeps({ manager, latest: { "@opum-ai/tasks": "1.0.0" } });
    addModule("tasks", memoryIo(), deps);
    expect(deps.runs[0]?.args).toContain("--ignore-scripts");
  }
});

test("opum update moves an installed pair to one version in one invocation (AC2)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    installed: { "@opum-ai/context": "1.0.0", "@opum-ai/tasks": "1.0.0" },
    latest: { "@opum-ai/context": "2.0.0", "@opum-ai/tasks": "2.0.0" },
  });
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toHaveLength(1);
  expect(deps.runs[0]?.args).toEqual([
    "install",
    "-g",
    "--ignore-scripts",
    "@opum-ai/context@2.0.0",
    "@opum-ai/tasks@2.0.0",
  ]);
});

test("opum update never installs a module the user did not install (AC2)", () => {
  const deps = fakeDeps({
    installed: { "@opum-ai/tasks": "1.0.0" },
    latest: { "@opum-ai/context": "2.0.0", "@opum-ai/tasks": "2.0.0" },
  });
  updateAll(memoryIo(), deps);
  expect(deps.runs[0]?.args).toEqual([
    "install",
    "-g",
    "--ignore-scripts",
    "@opum-ai/tasks@2.0.0",
  ]);
});

test("opum update is a no-op when no Core-known module is installed", () => {
  const io = memoryIo();
  const deps = fakeDeps();
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toEqual([]);
  expect(io.out).toContain("no Core-known modules are installed");
});

test("opum update refuses and names both versions when the pair is out of step (Q4 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    installed: { "@opum-ai/context": "1.0.0", "@opum-ai/tasks": "1.0.0" },
    latest: { "@opum-ai/context": "2.0.0", "@opum-ai/tasks": "2.1.0" },
  });
  expect(updateAll(io, deps)).toBe(1);
  expect(deps.runs).toEqual([]);
  expect(io.err).toContain("2.0.0");
  expect(io.err).toContain("2.1.0");
});

test("opum list shows versions, legacy aliases and both headings (AC3, Q6 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    installed: { "@opum-ai/tasks": "3.2.1" },
    legacy: { context: { command: "lore", path: "/bin/lore", legacy: true } },
    onPath: [{ command: "opum-foo", path: "/bin/opum-foo" }],
  });
  expect(listInstalled(io, deps)).toBe(0);
  expect(io.out).toContain("Opum modules:");
  expect(io.out).toContain("tasks (opum-tasks)  3.2.1");
  expect(io.out).toContain("context (opum-context)  legacy lore (version unknown)");
  expect(io.out).toContain("Other opum-* commands on PATH:");
  expect(io.out).toContain("opum-foo  /bin/opum-foo");
});
