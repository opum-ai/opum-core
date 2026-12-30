import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  main,
  packageVersion,
  rethrowSignal,
  type CliIo,
  type LauncherDeps,
} from "../src/cli.js";
import type { InstallerDeps } from "../src/installer/install.js";
import type { DetectedCommand, ResolvedCommand } from "../src/launcher/presence.js";

/**
 * OCORE-5: launcher behaviour with an injected child/signal seam, so dispatch,
 * passthrough and reserved-command handling are tested without spawning a real
 * command. The real stdio/exit/signal passthrough is proven on each OS by
 * test/launcher-dispatch.test.ts under the node-smoke matrix.
 */

const root = join(__dirname, "..");

function memoryIo(): CliIo & { out: string; err: string } {
  const io = {
    out: "",
    err: "",
    stdout: { write: (chunk: string) => void (io.out += chunk) },
    stderr: { write: (chunk: string) => void (io.err += chunk) },
  };
  return io;
}

interface Calls {
  resolve: string[];
  detect: string[];
  run: { path: string; args: readonly string[] }[];
  rethrow: NodeJS.Signals[];
}

function fakeDeps(
  overrides: Partial<LauncherDeps> = {},
): LauncherDeps & { calls: Calls } {
  const calls: Calls = { resolve: [], detect: [], run: [], rethrow: [] };
  const deps: LauncherDeps = {
    resolve: (name) => {
      calls.resolve.push(name);
      return overrides.resolve ? overrides.resolve(name) : null;
    },
    detect: (name) => {
      calls.detect.push(name);
      return overrides.detect ? overrides.detect(name) : null;
    },
    list: overrides.list ?? (() => []),
    run:
      overrides.run ??
      ((path, args) => {
        calls.run.push({ path, args });
        return { status: 0, signal: null };
      }),
    rethrowSignal:
      overrides.rethrowSignal ??
      ((signal) => {
        calls.rethrow.push(signal);
        return 143;
      }),
  };
  return Object.assign(deps, { calls });
}

function resolved(command: string): ResolvedCommand {
  return { command, path: `/fake/bin/${command}` };
}

/** A hermetic installer seam so `list`/`add`/`update` never touch the machine. */
function fakeInstaller(overrides: Partial<InstallerDeps> = {}): InstallerDeps {
  return {
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: () => ({ status: 0, stdout: "", stderr: "" }),
    versionInfo: () => null,
    installedVersion: () => null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
    ...overrides,
  };
}

test("packageVersion reads the version from package.json", () => {
  const manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { version: string };
  expect(packageVersion()).toBe(manifest.version);
});

test("--help and -h print the usage and exit 0", () => {
  for (const argv of [["--help"], ["-h"]]) {
    const io = memoryIo();
    expect(main(argv, io, fakeDeps())).toBe(0);
    expect(io.out).toContain("Usage: opum");
    expect(io.err).toBe("");
  }
});

test("--version and -v print the package version and exit 0", () => {
  for (const argv of [["--version"], ["-v"]]) {
    const io = memoryIo();
    expect(main(argv, io, fakeDeps())).toBe(0);
    expect(io.out).toBe(`${packageVersion()}\n`);
  }
});

// OCORE-95: update and add have their own help, answered before anything starts.
const UPDATE_HELP = "Usage: opum update\n\nMoves each installed product to its latest version. It doesn't update Opum Core itself;\nit names the command for that when a newer Core is out.\n";
const ADD_HELP = "Usage: opum add <module>\n\nInstalls a module. The modules: context, tasks, tracker\n";

test("opum update --help and -h print the help and end 0; any other argument ends 2, before anything starts", () => {
  const never = fakeInstaller({
    detect: () => {
      throw new Error("update with arguments must not start anything");
    },
  });
  for (const argv of [["update", "--help"], ["update", "-h"]]) {
    const io = memoryIo();
    expect(main(argv, io, fakeDeps(), never)).toBe(0);
    expect([io.out, io.err]).toEqual([UPDATE_HELP, ""]);
  }
  for (const argv of [["update", "--dry-run"], ["update", "x"]]) {
    const io = memoryIo();
    expect(main(argv, io, fakeDeps(), never)).toBe(2);
    expect([io.out, io.err]).toEqual(["", "opum: opum update takes no arguments.\nopum: usage: opum update\n"]);
  }
});

test("opum add --help and -h print the help and end 0, before anything starts", () => {
  const never = fakeInstaller({
    detect: () => {
      throw new Error("add with help must not start anything");
    },
  });
  for (const argv of [["add", "--help"], ["add", "-h"]]) {
    const io = memoryIo();
    expect(main(argv, io, fakeDeps(), never)).toBe(0);
    expect([io.out, io.err]).toEqual([ADD_HELP, ""]);
  }
});

test("bare opum lists Core-known modules and other opum-* under a separate heading (AC2)", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    detect: (name) =>
      name === "tasks"
        ? ({ command: "opum-tasks", path: "/bin/opum-tasks", legacy: false } satisfies DetectedCommand)
        : null,
    list: () => [resolved("opum-foo")],
  });
  expect(main([], io, deps, fakeInstaller())).toBe(0);
  expect(io.out).toContain("Opum modules:");
  expect(io.out).toContain("tasks (opum-tasks)  /bin/opum-tasks");
  expect(io.out).toContain("context (opum-context)  not installed");
  expect(io.out).toContain("Other opum-* commands on PATH:");
  expect(io.out).toContain("opum-foo  /fake/bin/opum-foo");
  // The listing never dispatches.
  expect(deps.calls.resolve).toEqual([]);
});

test("opum list reports installed versions and other opum-* under a separate heading (AC3)", () => {
  const io = memoryIo();
  const installer = fakeInstaller({
    installedVersion: (_manager, pkg) => (pkg === "@opum-ai/tasks" ? "1.0.0" : null),
    listOnPath: () => [resolved("opum-foo")],
  });
  expect(main(["list"], io, fakeDeps(), installer)).toBe(0);
  expect(io.out).toContain("Opum modules:");
  expect(io.out).toContain("tasks (opum-tasks)  1.0.0");
  expect(io.out).toContain("context (opum-context)  not installed");
  expect(io.out).toContain("Other opum-* commands on PATH:");
  expect(io.out).toContain("opum-foo  /fake/bin/opum-foo");
});

test("a known module installed only via its legacy alias is listed as such (Q6 A)", () => {
  const io = memoryIo();
  const installer = fakeInstaller({
    detectPresence: (id) =>
      id === "tasks"
        ? ({ command: "quest", path: "/bin/quest", legacy: true } satisfies DetectedCommand)
        : null,
  });
  expect(main(["list"], io, fakeDeps(), installer)).toBe(0);
  expect(io.out).toContain("tasks (opum-tasks)  legacy quest (version unknown)");
});

test("add, update and remove are Core's and are never dispatched (AC3)", () => {
  // add and update are handled by the installer; remove is post-1.0.0 (D6).
  for (const argv of [["add", "tasks"], ["update"], ["remove"]]) {
    const io = memoryIo();
    const deps = fakeDeps();
    expect(main(argv, io, deps, fakeInstaller())).not.toBeUndefined();
    expect(deps.calls.resolve).toEqual([]);
  }
  const io = memoryIo();
  expect(main(["remove"], io, fakeDeps(), fakeInstaller())).toBe(2);
  expect(io.err).toContain("post-1.0.0");
});

test("an unknown name exits non-zero naming opum list and never runs a command", () => {
  const io = memoryIo();
  const deps = fakeDeps({ resolve: () => null });
  expect(main(["nope"], io, deps)).toBe(1);
  expect(io.err).toContain("opum list");
  expect(io.err).toContain("opum-nope");
  expect(deps.calls.run).toEqual([]);
});

test("dispatch runs opum-<name> with the remaining argv and passes the exit code through", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    resolve: () => resolved("opum-greet"),
    run: (path, args) => {
      expect(path).toBe("/fake/bin/opum-greet");
      expect(args).toEqual(["a", "b"]);
      return { status: 7, signal: null };
    },
  });
  expect(main(["greet", "a", "b"], io, deps)).toBe(7);
});

test("a child killed by a signal is re-raised through rethrowSignal", () => {
  const io = memoryIo();
  const deps = fakeDeps({
    resolve: () => resolved("opum-x"),
    run: () => ({ status: null, signal: "SIGTERM" }),
    rethrowSignal: (signal) => {
      expect(signal).toBe("SIGTERM");
      return 143;
    },
  });
  expect(main(["x"], io, deps)).toBe(143);
});

test("a signal death with re-raising unavailable falls back to exit 128+N", () => {
  // The Windows fallback (OCORE-5 Q2 A), exercised on every OS: the child dies
  // by SIGTERM, re-raising it is impossible (kill throws), so the launcher must
  // exit 128+15 = 143. Uses the REAL rethrowSignal with kill stubbed to throw so
  // the test runner is never signalled.
  const io = memoryIo();
  const deps = fakeDeps({
    resolve: () => resolved("opum-x"),
    run: () => ({ status: null, signal: "SIGTERM" }),
    rethrowSignal: (signal) =>
      rethrowSignal(signal, () => {
        throw new Error("re-raising is unavailable on this platform");
      }),
  });
  expect(main(["x"], io, deps)).toBe(143);
});

test("a non-opum name is looked up as opum-<name> only (never a bare command)", () => {
  const io = memoryIo();
  const deps = fakeDeps({ resolve: () => resolved("opum-control") });
  main(["control"], io, deps);
  expect(deps.calls.resolve).toEqual(["control"]);
});
