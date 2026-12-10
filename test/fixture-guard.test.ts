import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertHostRuntime } from "./fixture-guard";

/**
 * Fleet rule (ODOC-692): a fixture may not link to a host binary, because a write through the link
 * overwrites the host's node/bun. The preload (bunfig.toml) wraps the link calls; these tests prove the
 * wrapper is reached through the ordinary named imports the other suites use.
 */

const made: string[] = [];
const REAL_TMP = realpathSync(tmpdir());
const tmp = () => {
  const dir = mkdtempSync(join(REAL_TMP, "fixture-guard-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const realNode = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();

test("a symlink or hard link to the host node is refused, before it can be written through", () => {
  const dir = tmp();
  expect(realNode, "node is on PATH").not.toBe("");
  expect(() => symlinkSync(realNode, join(dir, "node"))).toThrow(/fixture guard: refusing to create a symlink/);
  expect(() => linkSync(realNode, join(dir, "node-copy"))).toThrow(/fixture guard: refusing to create a hard link/);
  expect(() => symlinkSync("/etc/passwd", join(dir, "passwd"))).toThrow(/fixture guard: refusing to create a symlink/);
});

test("in-temp links, repository links and dangling in-temp links are allowed", () => {
  const dir = tmp();
  const target = join(dir, "target");
  writeFileSync(target, "x");
  symlinkSync(target, join(dir, "absolute")); // absolute, inside the tmpdir
  symlinkSync(join(dir, "target"), join(dir, "relative")); // resolved against the link's directory
  symlinkSync("target", join(dir, "sibling")); // ditto, relative
  symlinkSync(join(dir, "absent"), join(dir, "dangling")); // dangling but inside the tmpdir (.npmrc refusal fixtures)
  linkSync(target, join(dir, "hard")); // hard link inside the tmpdir
  symlinkSync(join(__dirname, "fixture-guard.ts"), join(dir, "from-repo")); // a target inside the repository root
});

test("the host-runtime tripwire names a stub-sized binary and an absent one", () => {
  const dir = tmp();
  const stub = join(dir, "stub");
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  expect(() => assertHostRuntime(stub)).toThrow(/under 4 KiB/);
  expect(() => assertHostRuntime(join(dir, "absent"))).toThrow(/cannot stat/);
  const real = join(dir, "real");
  writeFileSync(real, Buffer.alloc(8192));
  expect(() => assertHostRuntime(real)).not.toThrow();
});
