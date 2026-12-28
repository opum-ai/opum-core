import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { RELEASE_VERSION, committedVersionProblems, isHigher } from "../scripts/release-version.mjs";
import { planRelease } from "../scripts/release-plan.mjs";
import { releaseReceiptProblems } from "../scripts/verify-release-receipt.mjs";

/**
 * OCORE-79: a release version is X.Y.Z or X.Y.Z-rc.N, X.Y.Z is the version committed in
 * package.json, and it has to be new: not live, and higher than the one at `latest`.
 */

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore79-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("the release form accepts X.Y.Z and X.Y.Z-rc.N", () => {
  for (const good of ["1.0.0", "1.0.2", "0.0.0", "10.20.30", "1.0.2-rc.1", "2.1.0-rc.12"]) expect(good).toMatch(RELEASE_VERSION);
});

const refused: Array<[string, string]> = [
  ["a newline after the version", "1.0.2\n"],
  ["a second line", "1.0.2\n::error::x"],
  ["a space", "1.0.2 "],
  ["a leading v", "v1.0.2"],
  ["a leading zero", "1.0.02"],
  ["rc.0", "1.0.2-rc.0"],
  ["another prerelease", "1.0.2-beta.1"],
];
for (const [label, bad] of refused)
  test(`the release form refuses ${label}, in the script and in bash`, () => {
    expect(bad).not.toMatch(RELEASE_VERSION);
    const bash = spawnSync("bash", ["--noprofile", "--norc", "-c", '[[ $VERSION =~ $RE ]]'], { env: { PATH: process.env.PATH ?? "", VERSION: bad, RE: RELEASE_VERSION.source } });
    expect(bash.status).toBe(1);
  });

test("every version line in the release workflows is the scripts' pattern", () => {
  const lines = (path: string) => [...read(path).matchAll(/\$VERSION =~ (\S+) \]\]/g)].map((match) => match[1]);
  const release = lines(".github/workflows/release.yml");
  const verify = lines(".github/workflows/release-verify.yml");
  expect([release.length, verify.length]).toEqual([3, 2]);
  for (const line of [...release, ...verify]) expect(line).toBe(RELEASE_VERSION.source);
});

test("X.Y.Z must be the version committed in package.json, and a difference names both", () => {
  expect(committedVersionProblems("1.0.2", { version: "1.0.2" })).toEqual([]);
  expect(committedVersionProblems("1.0.2-rc.2", { version: "1.0.2" })).toEqual([]);
  for (const version of ["1.0.3", "1.0.3-rc.1"]) {
    const problems = committedVersionProblems(version, { version: "1.0.2" }).join("\n");
    expect(problems).toContain(`"${version}" does not match the version "1.0.2" in package.json`);
  }
  expect(committedVersionProblems("1.0.2", undefined).length).toBe(1);
});

test("the stored-candidate step refuses a version package.json does not say", () => {
  const dir = tmp();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.3" }));
  writeFileSync(join(dir, "receipt.json"), "{}");
  const run = spawnSync(
    process.execPath,
    [join(root, "scripts/verify-candidate.mjs"), "--receipt", "receipt.json", "--run-json", "receipt.json", "--tarball", "x.tgz", "--repository", "o/n", "--run-id", "1", "--sha", "a".repeat(40), "--version", "1.0.2", "--head-reachable-from", "HEAD", "--manifest", "package.json", "--out", "out"],
    { cwd: dir, encoding: "utf8" },
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('"1.0.2" does not match the version "1.0.3" in package.json');
});

const planned = (version: string, over: { latest?: string; versions?: unknown } = {}) =>
  () =>
    planRelease({
      version,
      tag: version.includes("-") ? "release-candidate" : "latest",
      status: 200,
      distTags: { latest: over.latest ?? "1.0.0" },
      versions: "versions" in over ? over.versions : { "0.0.0": {}, "1.0.0": {} },
    });

test("planning takes a version above latest, and refuses one that is not higher", () => {
  expect(planned("1.0.2")).not.toThrow();
  expect(planned("1.0.2-rc.1")).not.toThrow();
  expect(planned("1.0.0-rc.1")).toThrow("1.0.0-rc.1 is not higher than 1.0.0");
  expect(planned("1.0.2", { latest: "1.1.0" })).toThrow("1.0.2 is not higher than 1.1.0");
  expect(planned("1.0.2", { latest: "next" })).toThrow("cannot be compared");
});

test("planning refuses a version that is live under no tag, and an unreadable version list", () => {
  expect(planned("1.0.2-rc.1", { versions: { "1.0.2-rc.1": {} } })).toThrow("already live on the registry");
  for (const versions of [undefined, null, [], "x"]) expect(planned("1.0.2", { versions })).toThrow("not an object");
});

test("versions compare by number, and a stable one is above its rcs", () => {
  for (const [a, b] of [["1.0.10", "1.0.9"], ["1.10.0", "1.9.9"], ["1.0.2", "1.0.2-rc.9"], ["1.0.2-rc.10", "1.0.2-rc.9"], ["1.0.2-rc.1", "1.0.0"]]) {
    expect(isHigher(a!, b!), `${a} > ${b}`).toBe(true);
    expect(isHigher(b!, a!), `${b} > ${a}`).toBe(false);
  }
  expect(isHigher("1.0.0", "1.0.0")).toBe(false);
});

test("release-verify refuses a receipt whose commit is not the staging run's, by name", () => {
  const S = "a".repeat(40);
  const M = "b".repeat(40);
  const problems = (stagingSha?: string) => releaseReceiptProblems({ sha: S }, { stagingSha }).filter((p) => /S != M|staging run's commit/.test(p));
  expect(problems(S)).toEqual([]);
  expect(problems(M).join("\n")).toContain(`S != M: the candidate receipt names commit ${S}, but the staging run is at ${M}`);
  expect(problems(undefined).join("\n")).toContain("cannot be compared");
  expect(read(".github/workflows/release-verify.yml")).toContain('--candidate-run-id "$CANDIDATE_RUN_ID" --staging-sha "$PROVEN"');
});
