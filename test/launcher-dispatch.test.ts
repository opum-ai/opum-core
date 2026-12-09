import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * OCORE-5 AC5: real dispatch, stdio and exit-code passthrough, proven on each
 * OS. It spawns the built `bin/opum.cjs` under Node against a fake PATH holding
 * a stub module, so it exercises the true spawn path (not the injected fakes in
 * test/cli.test.ts). It is GATED on OPUM_LAUNCHER_INTEGRATION=1, set only by the
 * node-smoke CI matrix (ubuntu/macos/windows); elsewhere it skips. Requires
 * `dist/` to be built, which the node-smoke job does before this step.
 */

const integration = process.env.OPUM_LAUNCHER_INTEGRATION === "1";
const runTest = integration ? test : test.skip;
const isWindows = process.platform === "win32";
const separator = isWindows ? ";" : ":";
const bin = join(__dirname, "..", "bin", "opum.cjs");

function fixtureDir(): string {
  return mkdtempSync(join(tmpdir(), "opum-launcher-int-"));
}

/** A stub `opum-<name>` that echoes each argument on its own line and exits with `exitCode`. */
function writeStub(dir: string, name: string, exitCode: number): void {
  if (isWindows) {
    writeFileSync(
      join(dir, `${name}.cmd`),
      `@echo off\r\nfor %%A in (%*) do echo %%~A\r\n@exit /b ${exitCode}\r\n`,
    );
    return;
  }
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done\nexit ${exitCode}\n`,
  );
  chmodSync(path, 0o755);
}

function runBin(dir: string, args: string[]) {
  return spawnSync("node", [bin, ...args], {
    env: { ...process.env, PATH: `${dir}${separator}${process.env.PATH ?? ""}` },
    encoding: "utf8",
  });
}

runTest("dispatch passes argv through and the child's exit code out", () => {
  const dir = fixtureDir();
  writeStub(dir, "opum-echo", 3);
  const result = runBin(dir, ["echo", "alpha", "beta"]);
  expect(result.status).toBe(3);
  expect(result.stdout).toBe("alpha\nbeta\n");
  expect(result.stderr).toBe("");
});

runTest("an unknown module exits non-zero, names opum list, and runs nothing", () => {
  const dir = fixtureDir();
  const result = runBin(dir, ["does-not-exist"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("opum list");
});

test.skipIf(isWindows || !integration)(
  "a child killed by a signal makes the launcher die by the same signal",
  () => {
    const dir = fixtureDir();
    const path = join(dir, "opum-suicide");
    writeFileSync(path, `#!/bin/sh\nkill -TERM $$\n`);
    chmodSync(path, 0o755);
    const result = runBin(dir, ["suicide"]);
    expect(result.signal).toBe("SIGTERM");
  },
);
