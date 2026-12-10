import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertManifest } from "../scripts/check-package.mjs";
import { npmStagePresent } from "../scripts/assert-npm-stage.mjs";
import { RELEASE_VERSION, prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import { runProofProblems, selectRun } from "../scripts/prove-run.mjs";

/**
 * OCORE-17: the release workflow's gate and package jobs. Every refusal runs
 * beside the clean case in the same test, so green means the check accepts good
 * input and rejects each bad one.
 */

const root = join(__dirname, "..");
const SHA = "a".repeat(40);
const expectations = {
  path: ".github/workflows/ci.yml",
  events: ["push"],
  headRepository: "opum-ai/opum-core",
  headSha: SHA,
};
const goodRun = {
  id: 2,
  path: ".github/workflows/ci.yml",
  event: "push",
  head_sha: SHA,
  head_repository: { full_name: "opum-ai/opum-core" },
  conclusion: "success",
  created_at: "2026-12-10T10:00:00Z",
};

test("the which-run proof accepts a push run at the commit", () => {
  expect(runProofProblems(goodRun, expectations)).toEqual([]);
  expect(selectRun([goodRun], expectations).chosen?.id).toBe(2);
});

test("the which-run proof refuses each clause on its own, beside the clean run", () => {
  expect(runProofProblems(goodRun, expectations)).toEqual([]);
  const refused: Array<[string, Record<string, unknown>]> = [
    ["pull_request", { event: "pull_request" }],
    ["fork", { head_repository: { full_name: "evil/opum-core" } }],
    ["other commit", { head_sha: "b".repeat(40) }],
    ["other workflow", { path: ".github/workflows/other.yml" }],
    ["not success", { conclusion: "failure" }],
    ["no conclusion", { conclusion: undefined }],
    ["no head repository", { head_repository: undefined }],
    ["no event", { event: undefined }],
    ["no path", { path: undefined }],
    ["no head_sha", { head_sha: undefined }],
    ["workflow_dispatch (ci.yml has no such trigger)", { event: "workflow_dispatch" }],
  ];
  for (const [name, change] of refused) {
    const problems = runProofProblems({ ...goodRun, ...change }, expectations);
    expect(problems.length, name).toBeGreaterThan(0);
  }
  expect(runProofProblems("nope", expectations)).not.toEqual([]);
  expect(runProofProblems(null, expectations)).not.toEqual([]);
  // A missing expectation or an empty event list refuses even a good run.
  for (const missing of ["path", "headRepository", "headSha"])
    expect(runProofProblems(goodRun, { ...expectations, [missing]: undefined }).length, missing).toBeGreaterThan(0);
  expect(runProofProblems(goodRun, { ...expectations, events: [] })).not.toEqual([]);
});

test("the which-run CLI exits 0 on a proven run and refuses an unreadable, invalid, null or unproving list", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore17-"));
  const file = (name: string, body: string) => {
    writeFileSync(join(dir, name), body);
    return join(dir, name);
  };
  const run = (runs: string, extra: string[] = []) =>
    spawnSync(
      process.execPath,
      [
        join(root, "scripts/prove-run.mjs"),
        "--runs-json", runs, "--path", expectations.path, "--event", "push",
        "--head-repository", expectations.headRepository, "--head-sha", SHA, ...extra,
      ],
      { encoding: "utf8" },
    );
  const ok = run(file("ok.json", JSON.stringify([goodRun])));
  expect(ok.status).toBe(0);
  expect(ok.stdout).toContain(`proven_sha=${SHA}`);
  expect(ok.stdout).toContain("run_id=2");
  expect(run(file("pr.json", JSON.stringify([{ ...goodRun, event: "pull_request" }]))).status).toBe(1);
  expect(run(file("bad.json", "{not json")).status).toBe(1);
  expect(run(join(dir, "absent.json")).status).toBe(1);
  expect(run(file("null.json", "null")).status).toBe(1);
  expect(run(file("empty.json", "[]")).status).toBe(1);
  expect(spawnSync(process.execPath, [join(root, "scripts/prove-run.mjs")], { encoding: "utf8" }).status).toBe(2);
});

test("a newer pull_request run is never chosen over an older push run, and an all-refused list proves nothing", () => {
  const pr = { ...goodRun, id: 9, event: "pull_request", created_at: "2026-12-10T11:00:00Z" };
  expect(selectRun([pr, goodRun], expectations).chosen?.id).toBe(2);
  const none = selectRun([pr], expectations);
  expect(none.chosen).toBeNull();
  expect(none.rejected.length).toBe(1);
  expect(selectRun([], expectations).chosen).toBeNull();
  expect(selectRun("x", expectations).problems.length).toBe(1);
});

test("npm stage is proved by presence, never by version", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore17-"));
  const make = (name: string, code: number) => {
    const file = join(dir, name);
    // Exits `code` ONLY for exactly `stage publish --help`, so a changed probe goes red.
    writeFileSync(
      file,
      `#!/bin/sh\nif [ "$*" = "stage publish --help" ]; then exit ${code}; fi\nexit ${code === 0 ? 1 : 0}\n`,
    );
    chmodSync(file, 0o755);
    return file;
  };
  expect(npmStagePresent(make("with-stage", 0))).toBe(true);
  expect(npmStagePresent(make("without-stage", 1))).toBe(false);
  expect(npmStagePresent(join(dir, "missing"))).toBe(false);
});

test("the release copy drops private, sets the version, and the dev guard still refuses it", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(dev.private).toBe(true);
  expect(() => assertManifest(dev)).not.toThrow();
  for (const version of ["1.0.0-rc.1", "1.0.0-rc.12", "1.0.0"]) {
    const copy = prepareReleaseManifest(dev, version);
    expect(copy).not.toHaveProperty("private");
    expect(() => assertManifest(copy, { release: version })).not.toThrow();
    expect(() => assertManifest(copy)).toThrow(/private/);
  }
  expect(dev.private).toBe(true);
});

test("release mode refuses a private key and a wrong version, and the version grammar is closed", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = prepareReleaseManifest(dev, "1.0.0-rc.1");
  expect(() => assertManifest(copy, { release: "1.0.0-rc.1" })).not.toThrow();
  expect(() => assertManifest({ ...copy, private: false }, { release: "1.0.0-rc.1" })).toThrow(/private/);
  expect(() => assertManifest({ ...copy, private: true }, { release: "1.0.0-rc.1" })).toThrow(/private/);
  expect(() => assertManifest(copy, { release: "1.0.0" })).toThrow(/version/);
  for (const bad of ["1.0.1", "1.0.0-rc.0", "1.0.0-rc.01", "1.0.0-beta.1", "v1.0.0", "", "1.0.0 "])
    expect(() => prepareReleaseManifest(dev, bad), bad).toThrow();
});

/** The structural refusals over a workflow text, so each is provable on a mutation. */
function workflowProblems(source: string): string[] {
  const problems: string[] = [];
  // Whole-line comments explain the rules and name the forbidden words; only code counts.
  const text = source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const doc = Bun.YAML.parse(text) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: Record<string, any>;
  };
  if (/id-token/.test(text)) problems.push("id-token appears");
  if (/\bsecrets\b/.test(text)) problems.push("a secret is read");
  if (/NODE_AUTH_TOKEN|NPM_TOKEN/.test(text)) problems.push("an npm token variable appears");
  if (/\bnpm (stage )?publish\b/.test(text)) problems.push("a publish command appears");
  if (/self-hosted/.test(text)) problems.push("a self-hosted runner");
  if (Object.keys(doc.on).join() !== "workflow_dispatch") problems.push("trigger is not workflow_dispatch only");
  const scopes = [doc.permissions, ...Object.values(doc.jobs).map((job) => job.permissions)];
  for (const scope of scopes)
    for (const [name, level] of Object.entries(scope ?? {}))
      if (level !== "read") problems.push(`permission ${name} is ${level}`);
  const pinned = (uses: string) => /@[0-9a-f]{40}( |$)/.test(uses);
  for (const [name, job] of Object.entries(doc.jobs)) {
    if (job.environment !== undefined) problems.push(`job ${name} names an environment`);
    if (job.uses && !pinned(job.uses)) problems.push(`${job.uses} is not pinned to a SHA`);
    for (const step of job.steps ?? [])
      if (step.run !== undefined && step.shell !== "bash")
        problems.push(`step "${step.name}" has no shell: bash (pipefail)`);
    for (const step of job.steps ?? [])
      if (step.uses && !pinned(step.uses)) problems.push(`${step.uses} is not pinned to a SHA`);
  }
  // Ordering and exact commands that carry the gate (each is mutated below).
  const gate = doc.jobs.gate?.steps ?? [];
  const pack = doc.jobs.package?.steps ?? [];
  const runOf = (step: any) => String(step?.run ?? "");
  const isCheckout = (step: any) => /actions\/checkout/.test(step?.uses ?? "");
  if (!runOf(gate[0]).includes("refs/heads/main")) problems.push("the main refusal is not the first gate step");
  if (!isCheckout(gate[1])) problems.push("gate does not check out directly after the main refusal");
  const prove = gate.map(runOf).find((run: string) => run.includes("prove-run.mjs")) ?? "";
  if (!prove.includes('--head-sha "$SHA"')) problems.push("the proof is not against --head-sha $SHA");
  if (!/--event push\b/.test(prove) || /--event (?!push\b)/.test(prove)) problems.push("the proof's event list is not exactly push");
  const checkoutAt = pack.findIndex(isCheckout);
  if (checkoutAt !== 0) problems.push("the package job does not start with the checkout");
  if (!runOf(pack[checkoutAt + 1]).includes('git rev-parse HEAD')) problems.push("HEAD == PROVEN is not directly after the package checkout");
  const packRuns = pack.map(runOf);
  const idx = (needle: string) => packRuns.findIndex((run: string) => run.includes(needle));
  if (!packRuns.some((run: string) => run.includes("npm pack --ignore-scripts"))) problems.push("npm pack lacks --ignore-scripts");
  const prepared = idx("prepare-release-manifest.mjs");
  for (const needle of ["check-package.mjs --release", "smoke-packed.mjs"])
    if (!(idx(needle) > prepared && prepared > -1)) problems.push(`${needle} does not come after prepare`);
  if (!(idx("assert-npm-stage.mjs") > -1 && idx("assert-npm-stage.mjs") < idx("bun run build")))
    problems.push("npm stage is not asserted before the build");
  return problems;
}

test("the release workflow holds no credential, id-token, environment or publish, in every job and at workflow level", () => {
  const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(workflowProblems(text)).toEqual([]);
  const mutations: Array<[string, string, RegExp]> = [
    ["id-token", text.replace("contents: read\n\njobs:", "contents: read\n  id-token: write\n\njobs:"), /id-token/],
    ["a job id-token", text.replace("      actions: read\n", "      actions: read\n      id-token: write\n"), /id-token/],
    ["a secret", text.replace("GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.X }}"), /secret/],
    ["an environment", text.replace("    needs: gate\n", "    needs: gate\n    environment: npm-release\n"), /environment/],
    ["a write permission", text.replace("      actions: read\n", "      actions: write\n"), /permission actions is write/],
    ["an unpinned action", text.replace(/actions\/setup-node@[0-9a-f]{40}/, "actions/setup-node@v5"), /not pinned/],
    ["a publish", text.replace("node scripts/assert-npm-stage.mjs", "npm stage publish x.tgz"), /publish/],
    ["a job-level secret word", text.replace("      actions: read\n", "      actions: read\n    # x\n").replace("GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ github.token }}\n          Y: ${{ secrets.Z }}"), /secret/],
    ["a missing shell", text.replace("        shell: bash\n        env:\n          VERSION: ${{ inputs.version }}\n        run: node scripts/prepare", "        env:\n          VERSION: ${{ inputs.version }}\n        run: node scripts/prepare"), /shell: bash/],
    ["the proof against another sha", text.replace('--head-sha "$SHA"', '--head-sha "$GITHUB_SHA"'), /--head-sha/],
    ["workflow_dispatch in the event list", text.replace("--event push --head-repository", "--event push --event workflow_dispatch --head-repository"), /event list/],
    ["npm pack without --ignore-scripts", text.replace("npm pack --ignore-scripts", "npm pack"), /ignore-scripts/],
    ["the release check before prepare", text.replace("node scripts/prepare-release-manifest.mjs", "node scripts/check-package.mjs --release x\n          node scripts/prepare-release-manifest.mjs"), /after prepare/],
    ["a push trigger", text.replace("on:\n  workflow_dispatch:", "on:\n  push:\n  workflow_dispatch:"), /trigger/],
  ];
  for (const [name, mutated, expected] of mutations) {
    expect(mutated, name).not.toBe(text);
    expect(workflowProblems(mutated).join("\n"), name).toMatch(expected);
  }
});

test("the package job needs the gate, checks out the proven SHA and runs the G2 presence check before the build", () => {
  const doc = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/release.yml"), "utf8")) as any;
  const pack = doc.jobs.package;
  expect(pack.needs).toBe("gate");
  const checkout = pack.steps.find((step: any) => /actions\/checkout/.test(step.uses ?? ""));
  expect(checkout.with.ref).toBe("${{ needs.gate.outputs.proven_sha }}");
  const runs = pack.steps.map((step: any) => String(step.run ?? ""));
  const stage = runs.findIndex((run: string) => run.includes("assert-npm-stage.mjs"));
  const build = runs.findIndex((run: string) => run.includes("bun run build"));
  const prepare = runs.findIndex((run: string) => run.includes("prepare-release-manifest.mjs"));
  expect(stage).toBeGreaterThan(-1);
  expect(stage).toBeLessThan(build);
  expect(build).toBeLessThan(prepare);
  expect(doc.jobs.gate.steps.some((step: any) => String(step.run ?? "").includes("prove-run.mjs"))).toBe(true);
});

/** The gate's first step, run for real under bash with a given ref and version. */
function runGuard(ref: string, version: string) {
  const doc = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/release.yml"), "utf8")) as any;
  const guard = doc.jobs.gate.steps[0];
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", guard.run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", REF: ref, VERSION: version },
  });
}

test("the workflow's version guard accepts good versions and refuses a newline-smuggled one", () => {
  const doc = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/release.yml"), "utf8")) as any;
  // The bash literal is the same grammar as the manifest preparer's.
  const literal = /\[\[ \$VERSION =~ (\S+) \]\]/.exec(doc.jobs.gate.steps[0].run)?.[1];
  expect(literal).toBe(RELEASE_VERSION.source);
  for (const good of ["1.0.0", "1.0.0-rc.1", "1.0.0-rc.12"])
    expect(runGuard("refs/heads/main", good).status, good).toBe(0);
  for (const bad of ["1.0.0\nx", "1.0.0\n", "1.0.0-rc.0", "1.0.0-rc.01", "x1.0.0", "1.0.1", ""])
    expect(runGuard("refs/heads/main", bad).status, JSON.stringify(bad)).toBe(1);
  expect(runGuard("refs/heads/dev", "1.0.0").status).toBe(1);
});

test("an untrusted ref or version cannot start a second workflow command", () => {
  const hostile = runGuard("refs/heads/x\n::error::forged %0A", "1.0.0");
  expect(hostile.status).toBe(1);
  const lines = hostile.stdout.split("\n").filter((line) => line !== "");
  expect(lines.length).toBe(1);
  expect(lines[0]).toStartWith("::error::release.yml must be dispatched from main");
  expect(lines[0]).not.toContain("\n");
  expect(lines[0]).toContain("%250A");
});
