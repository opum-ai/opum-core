import { expect, test } from "bun:test";

import { main } from "../src/cli.js";
import {
  addModule,
  isBelowInstallFloor,
  MINIMUM_INSTALL_VERSION,
  parseVersionInfo,
  type InstallerDeps,
} from "../src/installer/install.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import type { ManagerRunResult, PackageManager } from "../src/installer/package-manager.js";

/**
 * OCORE-47 (DEC-317 (a12) item 3). With no pair-mate, `opum add` resolved the
 * registry's latest, which is the 0.0.0 name-reservation stub, and installed it
 * with exit 0. Nothing below 1.0.0 (including 0.0.0 and every 0.x) and nothing
 * the registry marks deprecated may be installed; both are exit 6, named with
 * the resolved version and the fix, and BEFORE any manager call.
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
  installed?: Record<string, string>;
  latest?: Record<string, { version: string; deprecated?: boolean }>;
  versions?: Record<string, { deprecated?: boolean } | null>;
} = {}): InstallerDeps & { runs: { manager: PackageManager; args: readonly string[] }[] } {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  return {
    runs,
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: (_manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager: "npm", args });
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
      return latest === undefined ? null : { version: latest.version, deprecated: latest.deprecated === true };
    },
    installedVersion: (_manager: PackageManager, pkg: string) => config.installed?.[pkg] ?? null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
}

const TASKS = "@opum-ai/tasks";

test("the floor is 1.0.0 by semver comparison", () => {
  expect(MINIMUM_INSTALL_VERSION).toBe("1.0.0");
  for (const below of ["0.0.0", "0.0.1", "0.9.9", "0.99.99", "1.0.0-rc.1", "1.0.0-0"])
    expect({ version: below, below: isBelowInstallFloor(below) }).toEqual({ version: below, below: true });
  for (const above of ["1.0.0", "1.0.0+build.5", "1.0.1", "1.2.3", "2.0.0", "10.0.0"])
    expect({ version: above, below: isBelowInstallFloor(above) }).toEqual({ version: above, below: false });
  // Fail closed: an unparseable or inexact string is refused, never read as above the floor.
  // `1.2.3-rc.01` is the OCORE-52 N-3 cross-check: EXACT_VERSION now refuses a leading-zero
  // pre-release identifier, and this predicate shares that one grammar, so it fails closed
  // (true) rather than parsing the form and reporting "not below the floor".
  for (const unparseable of ["", "latest", "1.x", "v1.0.0", "1.0", "01.2.3", "1.00.0", "1.0.00", "1.2.3-rc.01", "1.0.0-rc..1"])
    expect({ version: unparseable, below: isBelowInstallFloor(unparseable) }).toEqual({ version: unparseable, below: true });
});

test("the registry answer is read as a version string or an object, and nothing else", () => {
  expect(parseVersionInfo('"1.2.3"\n')).toEqual({ version: "1.2.3", deprecated: false });
  expect(parseVersionInfo('{"version":"1.2.3"}')).toEqual({ version: "1.2.3", deprecated: false });
  expect(parseVersionInfo('{"version":"1.2.3","deprecated":"use 2.x"}')).toEqual({ version: "1.2.3", deprecated: true });
  expect(parseVersionInfo('{"version":"1.2.3","deprecated":""}')).toEqual({ version: "1.2.3", deprecated: false });
  for (const unreadable of ["", "1.2.3", "not json", "null", "[]", '{"deprecated":"x"}', '{"version":"latest"}', '{"version":7}'])
    expect(parseVersionInfo(unreadable), unreadable).toBeNull();
});

test("the 0.0.0 stub is refused with exit 6 before any install, and 1.0.0 still installs", () => {
  const refused = io();
  const stub = deps({ latest: { [TASKS]: { version: "0.0.0" } } });
  expect(addModule("tasks", refused, stub)).toBe(exitCodes.validationOrDrift);
  expect(exitCodes.validationOrDrift).toBe(6);
  expect(stub.runs).toEqual([]);
  expect(refused.state.err).toContain("0.0.0");
  expect(refused.state.err).toContain("below 1.0.0");
  expect(refused.state.err).toContain("install the pair-mate first");
  expect(refused.state.err).toContain("Nothing was installed");

  // Every other below-floor answer is refused the same way.
  for (const version of ["0.0.1", "0.9.9", "0.99.0", "1.0.0-rc.1"]) {
    const one = io();
    const d = deps({ latest: { [TASKS]: { version } } });
    expect({ version, code: addModule("tasks", one, d) }).toEqual({ version, code: 6 });
    expect(d.runs, version).toEqual([]);
    expect(one.state.err, version).toContain(version);
  }

  // The clean case beside it: 1.0.0 installs exactly its resolved version.
  const ok = io();
  const good = deps({ latest: { [TASKS]: { version: "1.0.0" } } });
  expect(addModule("tasks", ok, good)).toBe(0);
  expect(good.runs).toEqual([{ manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TASKS}@1.0.0`] }]);
});

test("a deprecated version is refused with exit 6 before any install, and a current one installs", () => {
  const refused = io();
  const deprecated = deps({ latest: { [TASKS]: { version: "1.2.3", deprecated: true } } });
  expect(addModule("tasks", refused, deprecated)).toBe(6);
  expect(deprecated.runs).toEqual([]);
  expect(refused.state.err).toContain("1.2.3");
  expect(refused.state.err).toContain("deprecated");

  const ok = io();
  const current = deps({ latest: { [TASKS]: { version: "1.2.3" } } });
  expect(addModule("tasks", ok, current)).toBe(0);
  expect(current.runs).toEqual([{ manager: "npm", args: ["install", "-g", "--no-force", "--ignore-scripts", `${TASKS}@1.2.3`] }]);
});

test("the pair-mate's exact version is still taken, and the floor and deprecation apply to it too", () => {
  const ok = io();
  const paired = deps({ installed: { "@opum-ai/context": "1.4.0" }, latest: { [TASKS]: { version: "9.9.9" } } });
  expect(addModule("tasks", ok, paired)).toBe(0);
  expect(paired.runs[0]?.args).toContain(`${TASKS}@1.4.0`);
  expect(paired.runs[0]?.args).not.toContain(`${TASKS}@9.9.9`);

  // A mate's version below the floor is a resolved version below the floor.
  const below = io();
  const oldMate = deps({ installed: { "@opum-ai/context": "0.5.0" } });
  expect(addModule("tasks", below, oldMate)).toBe(6);
  expect(oldMate.runs).toEqual([]);
  expect(below.state.err).toContain("0.5.0");
  // The mate path's advice names the mate: it is installed, and it is the source of the version.
  expect(below.state.err).toContain("update context to a 1.x release");

  // A mate's version the registry marks deprecated is refused, and its advice is
  // keyed to the deprecation reason (OCORE-52 N-6): it names a release the
  // registry does not mark deprecated, never "a 1.x release" the user may be on.
  const dep = io();
  const deprecatedMate = deps({ installed: { "@opum-ai/context": "1.4.0" }, versions: { [`${TASKS}@1.4.0`]: { deprecated: true } } });
  expect(addModule("tasks", dep, deprecatedMate)).toBe(6);
  expect(deprecatedMate.runs).toEqual([]);
  expect(dep.state.err).toContain("update context to a release the registry does not mark deprecated");
  expect(dep.state.err).not.toContain("1.x release");

  // Unreadable metadata for the mate's version refuses (exit 1) rather than installing blind.
  const blind = io();
  const unreadable = deps({ installed: { "@opum-ai/context": "1.4.0" }, versions: { [`${TASKS}@1.4.0`]: null } });
  expect(addModule("tasks", blind, unreadable)).toBe(1);
  expect(unreadable.runs).toEqual([]);
  expect(blind.state.err).toContain("could not read the registry metadata");
});

test("the CLI carries exit 6 and 0 through, and installs nothing on the refusal", () => {
  const launcher = {
    resolve: () => null,
    detect: () => null,
    list: () => [],
    run: () => ({ status: 0, signal: null }),
    rethrowSignal: () => 0,
  };
  const refused = io();
  const bad = deps({ latest: { [TASKS]: { version: "0.0.0" } } });
  expect(main(["add", "tasks"], refused, launcher as never, bad)).toBe(6);
  expect(bad.runs).toEqual([]);

  const ok = io();
  const good = deps({ latest: { [TASKS]: { version: "1.0.0" } } });
  expect(main(["add", "tasks"], ok, launcher as never, good)).toBe(0);
  expect(good.runs).toHaveLength(1);
});

test("opum add's refusal text is pinned byte for byte (OCORE-51 N4)", () => {
  const below = io();
  addModule("tasks", below, deps({ latest: { [TASKS]: { version: "0.0.0" } } }));
  expect(below.state.err).toBe(
    `opum: refusing to install ${TASKS}@0.0.0: it is below 1.0.0, so it is not a release (0.0.0 is only the name reservation). Instead, install the pair-mate first, or wait for a 1.x release. Nothing was installed.\n`,
  );

  const deprecated = io();
  addModule("tasks", deprecated, deps({ latest: { [TASKS]: { version: "1.2.3", deprecated: true } } }));
  expect(deprecated.state.err).toBe(
    `opum: refusing to install ${TASKS}@1.2.3: the registry marks it deprecated. Instead, install the pair-mate first, or wait for a release the registry does not mark deprecated. Nothing was installed.\n`,
  );

  // The mate path names the mate in the fix.
  const mate = io();
  addModule("tasks", mate, deps({ installed: { "@opum-ai/context": "0.5.0" } }));
  expect(mate.state.err).toBe(
    `opum: refusing to install ${TASKS}@0.5.0: it is below 1.0.0, so it is not a release (0.0.0 is only the name reservation). Instead, update context to a 1.x release, or wait for one. Nothing was installed.\n`,
  );
});
