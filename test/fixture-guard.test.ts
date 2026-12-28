import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, promises as fsPromises, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsNamespace from "node:fs";
import { link as promisesLink, symlink as promisesSymlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { assertHostRuntime, folderSpellings, insideFixtureRoots } from "./fixture-guard";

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

test("the guard is reached through every import style the suites use: named, namespace, fs.promises and node:fs/promises", async () => {
  const dir = tmp();
  expect(realNode, "node is on PATH").not.toBe("");
  // namespace import
  expect(() => fsNamespace.symlinkSync(realNode, join(dir, "ns-node"))).toThrow(/fixture guard/);
  expect(() => fsNamespace.linkSync(realNode, join(dir, "ns-hard"))).toThrow(/fixture guard/);
  // the callback form of fs.symlink
  expect(() => fsNamespace.symlink(realNode, join(dir, "cb-node"), () => {})).toThrow(/fixture guard/);
  // fs.promises
  await expect(fsPromises.symlink(realNode, join(dir, "p-node"))).rejects.toThrow(/fixture guard/);
  await expect(fsPromises.link(realNode, join(dir, "p-hard"))).rejects.toThrow(/fixture guard/);
  // node:fs/promises
  await expect(promisesSymlink(realNode, join(dir, "fp-node"))).rejects.toThrow(/fixture guard/);
  await expect(promisesLink(realNode, join(dir, "fp-hard"))).rejects.toThrow(/fixture guard/);
  // greens in the same styles
  const target = join(dir, "target");
  writeFileSync(target, "x");
  fsNamespace.symlinkSync(target, join(dir, "ns-ok"));
  await fsPromises.symlink(target, join(dir, "p-ok"));
  await promisesSymlink(target, join(dir, "fp-ok"));
  await promisesLink(target, join(dir, "fp-hard-ok"));
});

test("the temporary folder counts in both spellings, and a target outside it is still refused", () => {
  const short = resolve("/opum-fake/RUNNER~1/Temp");
  const long = resolve("/opum-fake/runneradmin/Temp");
  const spellings = folderSpellings("any", () => short, () => long);
  for (const root of [short, long]) {
    expect(insideFixtureRoots(root, spellings), root).toBe(true);
    expect(insideFixtureRoots(join(root, "cli.js"), spellings), root).toBe(true);
    expect(insideFixtureRoots(`${root}-sibling`, spellings), root).toBe(false);
  }
  expect(insideFixtureRoots(resolve("/opum-fake/elsewhere/cli.js"), spellings)).toBe(false);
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
