import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { realInstallerDeps, updateAll, type InstallerDeps } from "../src/installer/install.js";

// OCORE-91: the version lookups of `opum update` share one limit of 15 s.

const CONTEXT = "@opum-ai/context";
const TASKS = "@opum-ai/tasks";
const TRACKER = "@opum-ai/tracker";
const CORE = "@opum-ai/core";

/** Every product and Core installed; each lookup takes its next number of seconds. */
function update(...seconds: number[]) {
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const asked: [string, number | undefined][] = [];
  const runs: (readonly string[])[] = [];
  let out = "";
  let err = "";
  const deps: InstallerDeps = {
    platform: "linux",
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: (_manager, args) => {
      runs.push(args);
      // A long install, which the lookups after it don't pay for.
      now += 120_000;
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (_manager, name, _version, limit) => {
      asked.push([name, limit]);
      now += (seconds[asked.length - 1] ?? 0) * 1_000;
      return { version: name === CORE ? "1.0.4" : "1.0.2", deprecated: false };
    },
    installedVersion: (_manager, name) => (name === CORE ? "1.0.3" : "1.0.0"),
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  try {
    const code = updateAll(
      { stdout: { write: (c) => void (out += c) }, stderr: { write: (c) => void (err += c) } },
      deps,
    );
    return { code, asked, runs, out, err };
  } finally {
    clock.mockRestore();
  }
}

test("each lookup gets at most 10 s of what is left of 15 s; installs don't count", () => {
  const { code, asked, out } = update(4, 4, 4);
  expect(asked).toEqual([
    [CONTEXT, 10_000],
    [TASKS, 10_000],
    [TRACKER, 7_000],
    [CORE, 3_000],
  ]);
  expect(code).toBe(0);
  expect(out).toContain("Opum Core 1.0.4 is out");
});

test("a product there is no time left for fails like any unread one, and nothing is installed", () => {
  const { code, asked, runs, err } = update(9, 6);
  expect(asked).toEqual([
    [CONTEXT, 10_000],
    [TASKS, 6_000],
  ]);
  expect([code, runs]).toEqual([1, []]);
  expect(err).toBe(`opum: could not read a registry version for ${TRACKER} from npm; refusing\n`);
});

test.skipIf(process.platform === "win32")("a timed npm lookup also gives npm its own limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore91-"));
  const record = join(dir, "args");
  writeFileSync(join(dir, "npm"), `#!/bin/sh\necho "$@" >> "${record}"\necho '"1.0.2"'\n`);
  chmodSync(join(dir, "npm"), 0o755);
  const deps = realInstallerDeps({ packageRoot: dir, path: dir });
  deps.versionInfo("npm", CONTEXT, undefined, 4_000);
  deps.versionInfo("npm", CONTEXT);
  expect(readFileSync(record, "utf8").split("\n")).toEqual([
    `view -g ${CONTEXT} version deprecated --json --fetch-retries=0 --fetch-timeout=4000`,
    `view -g ${CONTEXT} version deprecated --json`,
    "",
  ]);
});

test("a failed install names the products and the command to try again", () => {
  for (const [stderr, above] of [["npm ERR\n", " (its message is above)"], ["", ""]] as const) {
    let err = "";
    const code = updateAll(
      { stdout: { write: () => {} }, stderr: { write: (c) => void (err += c) } },
      {
        detect: () => ({ ok: true, manager: "npm" }),
        globalRoot: () => "/fake/global",
        run: () => ({ status: 7, stdout: "", stderr }),
        versionInfo: () => ({ version: "1.0.2", deprecated: false }),
        installedVersion: (_manager, name) => (name === CORE ? null : "1.0.0"),
        listOnPath: () => [],
        detectPresence: () => null,
        commandVersion: () => null,
        executableOnPath: () => false,
      },
    );
    expect(code).toBe(7);
    expect(err).toBe(
      `${stderr}opum: Opum Context and Opum Tasks: npm ended with an error${above}. To try again:\n    opum update\n`,
    );
  }
});
