import { expect, test } from "bun:test";

import { main } from "../src/cli.js";
import { updateAll, type InstallerDeps } from "../src/installer/install.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import type { ManagerRunResult, PackageManager } from "../src/installer/package-manager.js";
import type { KnownModule } from "../src/modules/known-modules.js";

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
  manager?: "npm" | "bun";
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
    detect: () => ({ ok: true, manager: config.manager ?? "npm" }),
    globalRoot: () => "/fake/global",
    run: (manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager, args });
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (manager: PackageManager, pkg: string, version?: string) => {
      versionCalls.push(manager);
      // Honour the version argument (OCORE-51 N2): an exact-version lookup
      // returns that version, never the configured latest.
      if (version !== undefined) return { version, deprecated: false };
      const latest = config.latest?.[pkg];
      return latest === undefined || latest === null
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

// A two-pair table injected into updateAll (OCORE-51 N1). The shipped table has
// one pair, so only an injected one can exercise the resolve-all-before-install
// guarantee across pairs.
const ALPHA = "@opum-ai/alpha";
const BETA = "@opum-ai/beta";
const GAMMA = "@opum-ai/gamma";
const DELTA = "@opum-ai/delta";
const TWO_PAIRS: readonly KnownModule[] = [
  { id: "alpha", command: "opum-alpha", packageName: ALPHA, pair: "alpha-beta" },
  { id: "beta", command: "opum-beta", packageName: BETA, pair: "alpha-beta" },
  { id: "gamma", command: "opum-gamma", packageName: GAMMA, pair: "gamma-delta" },
  { id: "delta", command: "opum-delta", packageName: DELTA, pair: "gamma-delta" },
];
const ALL_FOUR_INSTALLED = {
  [ALPHA]: "1.0.0",
  [BETA]: "1.0.0",
  [GAMMA]: "1.0.0",
  [DELTA]: "1.0.0",
};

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
      args: ["install", "-g", "--no-force", "--ignore-scripts", `${CONTEXT}@1.4.2`, `${TASKS}@1.4.2`, "--fetch-timeout=120000", "--fetch-retries=1"],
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
  for (const bad of ["latest", "1.x", "v1.0.0", "1.0", "next", "01.2.3", "1.00.0", "1.0.00"]) {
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

test("update passes the detected manager to the same version seam for npm and bun", () => {
  for (const manager of ["npm", "bun"] as const) {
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
            ? ["install", "-g", "--no-force", "--ignore-scripts", `${CONTEXT}@1.5.0`, `${TASKS}@1.5.0`, "--fetch-timeout=120000", "--fetch-retries=1"]
            : ["add", "-g", "--ignore-scripts", `${CONTEXT}@1.5.0`, `${TASKS}@1.5.0`],
      },
    ]);
  }
});

test("the fake versionInfo honours its version argument (OCORE-51 N2)", () => {
  const d = deps({ latest: { [TASKS]: { version: "9.9.9" } } });
  expect(d.versionInfo("npm", TASKS, "1.2.3")).toEqual({ version: "1.2.3", deprecated: false });
  expect(d.versionInfo("npm", TASKS)).toEqual({ version: "9.9.9", deprecated: false });
});

test("a later pair's refusal runs no install for an earlier, valid pair (OCORE-51 N1)", () => {
  const refused = io();
  const d = deps({
    installed: ALL_FOUR_INSTALLED,
    latest: {
      [ALPHA]: { version: "2.0.0" },
      [BETA]: { version: "2.0.0" },
      [GAMMA]: { version: "0.9.0" },
      [DELTA]: { version: "0.9.0" },
    },
  });
  // alpha-beta resolves cleanly and gamma-delta is below the floor: the whole
  // update refuses exit 6, and the earlier pair is never installed.
  expect(updateAll(refused, d, TWO_PAIRS)).toBe(6);
  expect(d.runs).toEqual([]);
  expect(refused.state.err).toContain("@0.9.0: it is below 1.0.0");

  // Positive control: with both pairs valid, BOTH installs run with the exact
  // specs the table builds, so the empty `runs` above is the refusal's effect
  // and not a table that never installed (OCORE-52 N-4: assert the exact specs,
  // not just the run count).
  const ok = io();
  const good = deps({
    installed: ALL_FOUR_INSTALLED,
    latest: {
      [ALPHA]: { version: "1.5.0" },
      [BETA]: { version: "1.5.0" },
      [GAMMA]: { version: "1.5.0" },
      [DELTA]: { version: "1.5.0" },
    },
  });
  expect(updateAll(ok, good, TWO_PAIRS)).toBe(0);
  expect(good.runs).toEqual([
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${ALPHA}@1.5.0`, `${BETA}@1.5.0`, "--fetch-timeout=120000", "--fetch-retries=1"] },
    { manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${GAMMA}@1.5.0`, `${DELTA}@1.5.0`, "--fetch-timeout=120000", "--fetch-retries=1"] },
  ]);
});

test("an out-of-step pair exits 1 BEFORE the floor's or deprecation's exit 6 (OCORE-52 N-5)", () => {
  // One member below the floor and the other above it: the pair is out of
  // step, so no single target is established and the refusal is exit 1 (target
  // unknown) BEFORE the floor check, which is exit 6 (target known, not
  // installable). Without the ordering this would be 6.
  const belowVsAbove = io();
  const d1 = deps({ installed: INSTALLED, latest: { [CONTEXT]: { version: "0.9.0" }, [TASKS]: { version: "2.0.0" } } });
  expect(updateAll(belowVsAbove, d1)).toBe(1);
  expect(d1.runs).toEqual([]);
  expect(belowVsAbove.state.err).toContain("out of step");
  expect(belowVsAbove.state.err).not.toContain("below 1.0.0");

  // Same ordering against deprecation: out of step is exit 1, not the
  // deprecation's exit 6.
  const depVsCurrent = io();
  const d2 = deps({
    installed: INSTALLED,
    latest: { [CONTEXT]: { version: "1.2.3", deprecated: true }, [TASKS]: { version: "1.3.0" } },
  });
  expect(updateAll(depVsCurrent, d2)).toBe(1);
  expect(d2.runs).toEqual([]);
  expect(depVsCurrent.state.err).toContain("out of step");

  // Control: when the pair DOES agree, the floor's exit 6 still fires.
  const agreedBelow = io();
  const d3 = deps({ installed: INSTALLED, latest: pairAt("0.9.0") });
  expect(updateAll(agreedBelow, d3)).toBe(6);
  expect(d3.runs).toEqual([]);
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
