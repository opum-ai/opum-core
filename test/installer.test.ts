import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acceptedSet,
  addModule,
  isExactVersion,
  listInstalled,
  PUBLIC_REGISTRY,
  realInstallerDeps,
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
  manager?: "npm" | "bun";
  installed?: Record<string, string>;
  latest?: Record<string, string>;
  deprecated?: Record<string, true>;
  unpublished?: string[];
  onPath?: ResolvedCommand[];
  legacy?: Record<string, DetectedCommand | null>;
  runStatus?: number;
  /** Agent CLIs (`claude`, `codex`) reported as on PATH; a lookup only, nothing is started. */
  agentCommands?: string[];
}

function fakeDeps(
  config: FakeConfig = {},
): InstallerDeps & { runs: { manager: PackageManager; args: readonly string[] }[] } {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  return {
    runs,
    detect: () => ({ ok: true, manager: config.manager ?? "npm" }),
    globalRoot: () => "/fake/global",
    run: (manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager, args });
      return { status: config.runStatus ?? 0, stdout: "", stderr: "" };
    },
    // OCORE-47: the seam reads the version and its deprecation in one lookup.
    versionInfo: (_manager: PackageManager, pkg: string, version?: string) => {
      if (version !== undefined) {
        if (config.unpublished?.includes(`${pkg}@${version}`)) return null;
        return { version, deprecated: config.deprecated?.[`${pkg}@${version}`] === true };
      }
      const latest = config.latest?.[pkg];
      if (latest === undefined) return null;
      return { version: latest, deprecated: config.deprecated?.[`${pkg}@${latest}`] === true };
    },
    installedVersion: (_manager: PackageManager, pkg: string) => config.installed?.[pkg] ?? null,
    listOnPath: () => config.onPath ?? [],
    detectPresence: (id: string) => config.legacy?.[id] ?? null,
    commandVersion: () => null,
    executableOnPath: (command: string) => config.agentCommands?.includes(command) ?? false,
  };
}

/** Write a fake manager executable that records its argv and cwd to `out` and prints a version's metadata. */
function writeFakeManager(dir: string, name: string, out: string): void {
  const content = `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
process.stdout.write(JSON.stringify({ version: "1.2.3" }) + "\\n");
`;
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

test("the accepted set names exactly context, tasks and tracker", () => {
  expect(acceptedSet()).toBe("context, tasks, tracker");
});

const VALID_VERSIONS = [
  "1.0.0",
  "0.0.0",
  "10.20.30",
  "1.0.0-rc.1",
  "1.0.0+build.5",
  "2.3.4-beta.2+build",
  // Pre-release/build grammar kept valid by the tightening (OCORE-52 N-2):
  // a numeric identifier may be 0, hyphenated alphanumerics are identifiers, and
  // a build identifier may carry leading zeros (§10).
  "1.0.0-0",
  "1.0.0-alpha-1",
  "1.0.0-0.3.7",
  "1.0.0+build.001",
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
  // The X.Y.Z core disallows leading zeros (semver 2.0.0 §2); npm rejects them.
  "01.2.3",
  "1.00.0",
  "1.0.00",
  // A pre-release numeric identifier has no leading zeros and no identifier is
  // empty (§9); build identifiers are non-empty dot-separated (§10). The loose
  // character class these replace admitted all of them (OCORE-52 N-2).
  "1.0.0-rc.01",
  "1.0.0-rc..1",
  "1.0.0-.",
  "1.0.0+a..b",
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

test("pre-release and build identifiers obey semver §9/§10 strictly (OCORE-52 N-2)", () => {
  // Both ways in one place: exact semver forms are accepted, and each form the
  // old loose class wrongly admitted (leading-zero numeric pre-release
  // identifier, empty identifier, empty build identifier) is now refused.
  const accepted = ["1.0.0-0", "1.0.0-rc.1", "1.0.0-alpha-1", "1.0.0-0.3.7", "1.0.0-x.7.z.92", "1.0.0+build.001"];
  for (const version of accepted) {
    expect({ version, ok: isExactVersion(version) }).toEqual({ version, ok: true });
  }
  const refused = ["1.0.0-rc.01", "1.0.0-01", "1.0.0-rc..1", "1.0.0-.", "1.0.0-", "1.0.0+a..b"];
  for (const version of refused) {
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
  expect(io.err).toContain("accepted modules: context, tasks, tracker");
  expect(deps.runs).toEqual([]);
});

test("opum add installs the registry latest with --ignore-scripts when no mate is present", () => {
  const io = memoryIo();
  const deps = fakeDeps({ latest: { "@opum-ai/tasks": "1.2.3" } });
  expect(addModule("tasks", io, deps)).toBe(0);
  expect(deps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", "@opum-ai/tasks@1.2.3"] },
  ]);
});

test("opum add refuses a null registry answer and never installs an unpinned spec", () => {
  const io = memoryIo();
  const deps = fakeDeps(); // versionInfo returns null
  expect(addModule("tasks", io, deps)).toBe(1);
  expect(deps.runs).toEqual([]);
  expect(io.err).toContain("could not read a registry version");
  expect(io.err).toContain("refusing to install an unpinned spec");
});

test("version lookup passes -g (npm/bun) or --registry (pnpm), pins cwd, and reads version and deprecation together", () => {
  const cases: [PackageManager, string[]][] = [
    ["npm", ["view", "-g", "@opum-ai/tasks", "version", "deprecated", "--json"]],
    ["bun", ["pm", "view", "-g", "@opum-ai/tasks", "--json"]],
    ["pnpm", ["view", `--registry=${PUBLIC_REGISTRY}`, "@opum-ai/tasks", "version", "deprecated", "--json"]],
  ];
  for (const [manager, expected] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "opum-pm-"));
    const packageRoot = mkdtempSync(join(tmpdir(), "opum-root-"));
    const out = join(dir, "out.json");
    writeFakeManager(dir, manager, out);
    const deps = realInstallerDeps({ packageRoot, path: dir, platform: process.platform });
    expect({ manager, info: deps.versionInfo(manager, "@opum-ai/tasks") }).toEqual({
      manager,
      info: { version: "1.2.3", deprecated: false },
    });
    const recorded = JSON.parse(readFileSync(out, "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect({ manager, argv: recorded.argv }).toEqual({ manager, argv: expected });
    expect({ manager, cwd: realpathSync(recorded.cwd) }).toEqual({
      manager,
      cwd: realpathSync(packageRoot),
    });
  }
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

test("--ignore-scripts is in the built command for every usable manager (Q5 A)", () => {
  for (const manager of ["npm", "bun"] as const) {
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
    "--no-force",
    "--ignore-scripts",
    "@opum-ai/context@2.0.0",
    "@opum-ai/tasks@2.0.0",
    "--fetch-timeout=120000",
    "--fetch-retries=1",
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
    "--no-force",
    "--ignore-scripts",
    "@opum-ai/tasks@2.0.0",
    "--fetch-timeout=120000",
    "--fetch-retries=1",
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

// ---------------------------------------------------------------------------
// OCORE-77 A: after a successful add, the plugin commands of each agent on PATH
// ---------------------------------------------------------------------------

test("opum add names the Claude Code plugin commands after a successful install (OCORE-77 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    latest: { "@opum-ai/tasks": "1.2.3" },
    agentCommands: ["claude"],
  });
  expect(addModule("tasks", io, deps)).toBe(0);
  expect(io.out).toBe(
    "To use Opum Tasks in Claude Code, run (skip this if the plugin is already installed):\n" +
      "claude plugin marketplace add opum-ai/opum-marketplace\n" +
      "claude plugin install opum-tasks@opum\n",
  );
});

test("opum add names the Codex plugin commands and the context plugin (OCORE-77 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    latest: { "@opum-ai/context": "1.2.3" },
    agentCommands: ["codex"],
  });
  expect(addModule("context", io, deps)).toBe(0);
  expect(io.out).toBe(
    "To use Opum Context in Codex, run (skip this if the plugin is already installed):\n" +
      "codex plugin marketplace add opum-ai/opum-marketplace\n" +
      "codex plugin add opum-context@opum\n",
  );
});

test("opum add names both agents when both are on PATH (OCORE-77 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    latest: { "@opum-ai/tasks": "1.2.3" },
    agentCommands: ["claude", "codex"],
  });
  expect(addModule("tasks", io, deps)).toBe(0);
  expect(io.out).toBe(
    "To use Opum Tasks in Claude Code, run (skip this if the plugin is already installed):\n" +
      "claude plugin marketplace add opum-ai/opum-marketplace\n" +
      "claude plugin install opum-tasks@opum\n" +
      "\n" +
      "To use Opum Tasks in Codex, run (skip this if the plugin is already installed):\n" +
      "codex plugin marketplace add opum-ai/opum-marketplace\n" +
      "codex plugin add opum-tasks@opum\n",
  );
});

test("opum add prints nothing when no agent is on PATH (OCORE-77 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({ latest: { "@opum-ai/tasks": "1.2.3" } });
  expect(addModule("tasks", io, deps)).toBe(0);
  expect(io.out).toBe("");
});

test("opum add prints nothing after a failed install, whatever agents are on PATH (OCORE-77 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    latest: { "@opum-ai/tasks": "1.2.3" },
    agentCommands: ["claude", "codex"],
    runStatus: 1,
  });
  expect(addModule("tasks", io, deps)).toBe(1);
  expect(io.out).toBe("");
});

test("opum add tracker never names plugin commands (OCORE-77 A)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    latest: { "@opum-ai/tracker": "1.2.3" },
    agentCommands: ["claude", "codex"],
  });
  expect(addModule("tracker", io, deps)).toBe(0);
  expect(deps.runs).toHaveLength(1);
  expect(io.out).toBe("");
});

// ---------------------------------------------------------------------------
// OCORE-77 B: opum update points from the pre-rebrand packages to the new ones
// ---------------------------------------------------------------------------

test("opum update names lore and its add command when only lore is installed (OCORE-77 B)", () => {
  const io = memoryIo();
  const deps = fakeDeps({ installed: { "@opum-ai/lore": "0.6.0" } });
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toEqual([]);
  expect(io.out).toBe(
    "opum: no Core-known modules are installed, but the old package @opum-ai/lore is installed (version 0.6.0). Run `opum add context` to install its successor @opum-ai/context.\n",
  );
});

test("opum update names quest and its add command when only quest is installed (OCORE-77 B)", () => {
  const io = memoryIo();
  const deps = fakeDeps({ installed: { "@opum-ai/quest": "0.15.1" } });
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toEqual([]);
  expect(io.out).toBe(
    "opum: no Core-known modules are installed, but the old package @opum-ai/quest is installed (version 0.15.1). Run `opum add tasks` to install its successor @opum-ai/tasks.\n",
  );
});

test("opum update names both old packages when both are installed (OCORE-77 B)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    installed: { "@opum-ai/lore": "0.6.0", "@opum-ai/quest": "0.15.1" },
  });
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toEqual([]);
  expect(io.out).toBe(
    "opum: no Core-known modules are installed, but the old package @opum-ai/lore is installed (version 0.6.0). Run `opum add context` to install its successor @opum-ai/context.\n" +
      "opum: no Core-known modules are installed, but the old package @opum-ai/quest is installed (version 0.15.1). Run `opum add tasks` to install its successor @opum-ai/tasks.\n",
  );
});

test("opum update updates normally and says nothing about lore when one old and one new package are installed (OCORE-77 B)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    installed: { "@opum-ai/lore": "0.6.0", "@opum-ai/tasks": "1.0.0" },
    latest: { "@opum-ai/context": "2.0.0", "@opum-ai/tasks": "2.0.0" },
  });
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", "@opum-ai/tasks@2.0.0", "--fetch-timeout=120000", "--fetch-retries=1"] },
  ]);
  expect(io.out).not.toContain("lore");
});

test("the old-package sentence names the version, so it stays true for a 1.0.x alias package (OCORE-77 B)", () => {
  const io = memoryIo();
  const deps = fakeDeps({ installed: { "@opum-ai/lore": "1.0.0" } });
  expect(updateAll(io, deps)).toBe(0);
  expect(deps.runs).toEqual([]);
  expect(io.out).toBe(
    "opum: no Core-known modules are installed, but the old package @opum-ai/lore is installed (version 1.0.0). Run `opum add context` to install its successor @opum-ai/context.\n",
  );
});
