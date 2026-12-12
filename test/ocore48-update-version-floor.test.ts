import { expect, test } from "bun:test";

import { main } from "../src/cli.js";
import { updateAll, type InstallerDeps } from "../src/installer/install.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import type { ManagerRunResult, PackageManager } from "../src/installer/package-manager.js";

/**
 * OCORE-48 (DEC-317 (a12) item 3, mirrored from `opum add`/OCORE-47). `opum
 * update` moves each installed pair to the registry latest, applying neither the
 * 1.0.0 floor nor the deprecation check. It must now refuse a target below
 * 1.0.0 or one the registry marks deprecated with exit 6, an unparseable or
 * unreadable answer with exit 1, name the version and the fix, and attempt no
 * manager call. A clean 1.x target still moves the pair in one invocation.
 */

const io = () => {
  const state = { out: "", err: "" };
  return {
    state,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
};

function deps(config: {
  manager?: PackageManager;
  installed?: Record<string, string>;
  latest?: Record<string, { version: string; deprecated?: boolean } | null>;
} = {}): InstallerDeps & {
  runs: { manager: PackageManager; args: readonly string[] }[];
  versionCalls: PackageManager[];
} {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  const versionCalls: PackageManager[] = [];
  return {
    runs,
    versionCalls,
    detect: () => config.manager ?? "npm",
    globalRoot: () => "/fake/global",
    run: (manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager, args });
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (manager: PackageManager, pkg: string) => {
      versionCalls.push(manager);
      const latest = config.latest?.[pkg];
      return latest === undefined || latest === null
        ? null
        : { version: latest.version, deprecated: latest.deprecated === true };
    },
    installedVersion: (_manager: PackageManager, pkg: string) => config.installed?.[pkg] ?? null,
    listOnPath: () => [],
    detectPresence: () => null,
  };
}

const CONTEXT = "@opum-ai/context";
const TASKS = "@opum-ai/tasks";
const PAIR = "pair context+tasks";

/** Both members of the pair at the same registry latest, which is what update reads. */
function pairAt(version: string, deprecated = false): Record<string, { version: string; deprecated?: boolean }> {
  return {
    [CONTEXT]: { version, deprecated },
    [TASKS]: { version, deprecated },
  };
}

const INSTALLED = { [CONTEXT]: "1.0.0", [TASKS]: "1.0.0" };

test("a pair target below 1.0.0 is refused with exit 6 before any install, and 1.x still moves", () => {
  for (const version of ["0.0.0", "0.0.1", "0.9.9", "0.99.0", "1.0.0-rc.1", "1.0.0-0"]) {
    const one = io();
    const d = deps({ installed: INSTALLED, latest: pairAt(version) });
    expect({ version, code: updateAll(one, d) }).toEqual({ version, code: exitCodes.validationOrDrift });
    expect(exitCodes.validationOrDrift).toBe(6);
    expect(d.runs, version).toEqual([]);
    expect(one.state.err, version).toContain(`@${version}: it is below 1.0.0`);
    expect(one.state.err, version).toContain("below 1.0.0");
    expect(one.state.err, version).toContain(PAIR);
    expect(one.state.err, version).toContain("wait for a 1.x release");
    expect(one.state.err, version).toContain("Nothing was updated");
  }

  // The clean case beside it: a 1.x target moves the installed pair in one invocation.
  const ok = io();
  const good = deps({ installed: INSTALLED, latest: pairAt("1.4.2") });
  expect(updateAll(ok, good)).toBe(0);
  expect(good.runs).toEqual([
    {
      manager: "npm",
      args: ["install", "-g", "--ignore-scripts", `${CONTEXT}@1.4.2`, `${TASKS}@1.4.2`],
    },
  ]);
  expect(ok.state.err).toBe("");
});

test("a deprecated pair target is refused with exit 6 before any install, and a current one moves", () => {
  const refused = io();
  const deprecated = deps({ installed: INSTALLED, latest: pairAt("1.2.3", true) });
  expect(updateAll(refused, deprecated)).toBe(6);
  expect(deprecated.runs).toEqual([]);
  expect(refused.state.err).toContain("1.2.3");
  expect(refused.state.err).toContain(PAIR);
  expect(refused.state.err).toContain("deprecated");
  expect(refused.state.err).toContain("wait for a release the registry does not mark deprecated");
  expect(refused.state.err).toContain("Nothing was updated");

  // A registry can mark ONE member's version deprecated and not the other's.
  // Both orders are refused, so `some` is distinguished from `every` and from
  // reading only the first member.
  for (const [label, latest] of [
    [
      "first deprecated",
      { [CONTEXT]: { version: "1.2.3", deprecated: true }, [TASKS]: { version: "1.2.3" } },
    ],
    [
      "second deprecated",
      { [CONTEXT]: { version: "1.2.3" }, [TASKS]: { version: "1.2.3", deprecated: true } },
    ],
  ] as const) {
    const one = io();
    const d = deps({ installed: INSTALLED, latest });
    expect({ label, code: updateAll(one, d) }).toEqual({ label, code: 6 });
    expect(d.runs, label).toEqual([]);
    expect(one.state.err, label).toContain("1.2.3");
    expect(one.state.err, label).toContain("deprecated");
  }

  const ok = io();
  const current = deps({ installed: INSTALLED, latest: pairAt("1.2.3") });
  expect(updateAll(ok, current)).toBe(0);
  expect(current.runs).toHaveLength(1);
});

test("an unparseable registry version is refused fail-closed with exit 1", () => {
  for (const bad of ["latest", "1.x", "v1.0.0", "1.0", "next"]) {
    const one = io();
    const d = deps({ installed: INSTALLED, latest: pairAt(bad) });
    expect({ bad, code: updateAll(one, d) }).toEqual({ bad, code: 1 });
    expect(d.runs, bad).toEqual([]);
    expect(one.state.err, bad).toContain(JSON.stringify(bad));
  }
});

test("an unreadable registry answer is exit 1 and never installs, even when only one member is unreadable", () => {
  // Both answers unreadable: named by package, exit 1, no manager call.
  const both = io();
  const none = deps({ installed: INSTALLED, latest: { [CONTEXT]: null, [TASKS]: null } });
  expect(updateAll(both, none)).toBe(1);
  expect(none.runs).toEqual([]);
  expect(both.state.err).toContain("could not read a registry version");
  expect(both.state.err).toContain(CONTEXT);

  // One member readable and one unreadable: the pair is never moved on a
  // partial reading (the pre-OCORE-48 code silently dropped the null).
  const one = io();
  const partial = deps({ installed: INSTALLED, latest: { [CONTEXT]: null, [TASKS]: { version: "2.0.0" } } });
  expect(updateAll(one, partial)).toBe(1);
  expect(partial.runs).toEqual([]);
  expect(one.state.err).toContain("could not read a registry version");
  expect(one.state.err).toContain(CONTEXT);

  // The FIRST-valid / SECOND-unreadable order too, so a check that read only
  // the first member would be caught.
  const second = io();
  const secondNull = deps({
    installed: INSTALLED,
    latest: { [CONTEXT]: { version: "2.0.0" }, [TASKS]: null },
  });
  expect(updateAll(second, secondNull)).toBe(1);
  expect(secondNull.runs).toEqual([]);
  expect(second.state.err).toContain("could not read a registry version");
  expect(second.state.err).toContain(TASKS);
});

test("update passes the detected manager to the same version seam for npm, bun and pnpm", () => {
  for (const manager of ["npm", "bun", "pnpm"] as const) {
    // A below-floor target refuses identically under every manager, so the
    // version/deprecation metadata is read the same way for all three.
    const refused = io();
    const bad = deps({ manager, installed: INSTALLED, latest: pairAt("0.9.0") });
    expect({ manager, code: updateAll(refused, bad) }).toEqual({ manager, code: 6 });
    expect(bad.runs, manager).toEqual([]);
    // Every pair member is read through versionInfo with the detected manager.
    expect(bad.versionCalls, manager).toEqual([manager, manager]);

    const ok = io();
    const good = deps({ manager, installed: INSTALLED, latest: pairAt("1.5.0") });
    expect({ manager, code: updateAll(ok, good) }).toEqual({ manager, code: 0 });
    expect(good.versionCalls, manager).toEqual([manager, manager]);
    expect(good.runs).toEqual([
      {
        manager,
        args:
          manager === "npm"
            ? ["install", "-g", "--ignore-scripts", `${CONTEXT}@1.5.0`, `${TASKS}@1.5.0`]
            : ["add", "-g", "--ignore-scripts", `${CONTEXT}@1.5.0`, `${TASKS}@1.5.0`],
      },
    ]);
  }
});

test("the CLI carries exit 6 and 0 through for update, and installs nothing on the refusal", () => {
  const launcher = {
    resolve: () => null,
    detect: () => null,
    list: () => [],
    run: () => ({ status: 0, signal: null }),
    rethrowSignal: () => 0,
  };
  const refused = io();
  const bad = deps({ installed: INSTALLED, latest: pairAt("0.0.0") });
  expect(main(["update"], refused, launcher as never, bad)).toBe(6);
  expect(bad.runs).toEqual([]);

  const ok = io();
  const good = deps({ installed: INSTALLED, latest: pairAt("1.0.0") });
  expect(main(["update"], ok, launcher as never, good)).toBe(0);
  expect(good.runs).toHaveLength(1);
});
