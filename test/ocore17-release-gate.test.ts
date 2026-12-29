import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertManifest } from "../scripts/check-package.mjs";
import { npmStagePresent } from "../scripts/assert-npm-stage.mjs";
import { RELEASE_VERSION, prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import { runProofProblems, selectRun } from "../scripts/prove-run.mjs";
import { workflowProblems } from "./release-workflow-scan";

/**
 * OCORE-17: the release workflow's gate and package jobs. Every refusal runs
 * beside the clean case in the same test, so green means the check accepts good
 * input and rejects each bad one.
 */

const root = join(__dirname, "..");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore17-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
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
  const dir = tmp();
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
  const dir = tmp();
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
  for (const version of ["1.0.3-rc.1", "1.0.3-rc.12", "1.0.3"]) {
    const copy = prepareReleaseManifest(dev, version);
    expect(copy).not.toHaveProperty("private");
    expect(() => assertManifest(copy, { release: version })).not.toThrow();
    expect(() => assertManifest(copy)).toThrow(/private/);
  }
  expect(dev.private).toBe(true);
});

test("release mode refuses a private key and a wrong version, and the version grammar is closed", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = prepareReleaseManifest(dev, "1.0.3-rc.1");
  expect(() => assertManifest(copy, { release: "1.0.3-rc.1" })).not.toThrow();
  expect(() => assertManifest({ ...copy, private: false }, { release: "1.0.3-rc.1" })).toThrow(/private/);
  expect(() => assertManifest({ ...copy, private: true }, { release: "1.0.3-rc.1" })).toThrow(/private/);
  expect(() => assertManifest(copy, { release: "1.0.3" })).toThrow(/version/);
  for (const bad of ["1.0.4", "1.0.3-rc.0", "1.0.3-rc.01", "1.0.3-beta.1", "v1.0.3", "", "1.0.3 "])
    expect(() => prepareReleaseManifest(dev, bad), bad).toThrow();
});

const GATE_CHECKOUT =
  "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          persist-credentials: false\n";

test("the release workflow holds no credential, id-token, environment or publish, in every job and at workflow level", () => {
  const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(workflowProblems(text)).toEqual([]);
  const mutations: Array<[string, string, RegExp]> = [
    ["id-token", text.replace("contents: read\n\njobs:", "contents: read\n  id-token: write\n\njobs:"), /workflow-level permissions/],
    ["a job id-token", text.replace("      actions: read\n", "      actions: read\n      id-token: write\n"), /id-token/],
    ["a secret", text.replace("GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.X }}"), /secret/],
    ["an environment", text.replace("    needs: gate\n", "    needs: gate\n    environment: npm-release\n"), /environment/],
    ["a write permission", text.replace("      actions: read\n", "      actions: write\n"), /permission actions is "write"/],
    ["an unpinned action", text.replace(/actions\/setup-node@[0-9a-f]{40}/, "actions/setup-node@v5"), /not pinned/],
    ["a publish", text.replace("node scripts/assert-npm-stage.mjs", "npm stage publish x.tgz"), /publish/],
    ["a secret hidden in a comment line inside a run block", text.replace('          gh api "repos/$REPO', '          # ${{ secrets.NPM_TOKEN }}\n          gh api "repos/$REPO'), /secret/],
    ["NODE_AUTH_TOKEN", text.replace("REPO: ${{ github.repository }}", "REPO: ${{ github.repository }}\n          NODE_AUTH_TOKEN: x"), /npm token/],
    ["a self-hosted runner", text.replace("runs-on: ubuntu-latest", "runs-on: self-hosted"), /self-hosted/],
    ["an unpinned job-level uses", text + "\n  caller:\n    uses: owner/repo/.github/workflows/x.yml@v1\n", /reusable-workflow call/],
    ["a pinned remote reusable-workflow job", text + "\n  caller:\n    uses: owner/repo/.github/workflows/x.yml@" + "a".repeat(40) + "\n", /reusable-workflow call/],
    ["the gate checkout above the main refusal", text.replace(GATE_CHECKOUT, "").replace("      - name: Resolve the mode", GATE_CHECKOUT + "      - name: Resolve the mode"), /main refusal is not the first/],
    ["HEAD == PROVEN replaced by true", text.replace('run: test "$(git rev-parse HEAD)" = "$PROVEN"', 'run: "true"'), /directly after the package checkout/],
    ["HEAD compared against another value", text.replace('= "$PROVEN"', '= "x"'), /directly after the package checkout/],
    ["the package checkout away from proven_sha", text.replace("ref: ${{ needs.gate.outputs.proven_sha }}", "ref: ${{ github.sha }}"), /not at the gate's proven_sha/],
    ["G2 after the build", text.replace("node scripts/assert-npm-stage.mjs", "true").replace("bun run build\n", "bun run build\n          node scripts/assert-npm-stage.mjs\n"), /before the build/],
    ["smoke-packed before prepare", text.replace("          node scripts/smoke-packed.mjs\n", "").replace("bun run build\n", "bun run build\n          node scripts/smoke-packed.mjs\n"), /smoke-packed.mjs does not come after prepare/],
    ["a missing shell", text.replace("        shell: bash\n        env:\n          VERSION: ${{ inputs.version }}\n        run: node scripts/prepare", "        env:\n          VERSION: ${{ inputs.version }}\n        run: node scripts/prepare"), /shell: bash/],
    ["the proof against another sha", text.replace('--head-sha "$SHA"', '--head-sha "$GITHUB_SHA"'), /which-run proof step is not byte for byte|--head-sha/],
    ["workflow_dispatch in the event list", text.replace("--event push --head-repository", "--event push --event workflow_dispatch --head-repository"), /which-run proof step is not byte for byte|event list/],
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

/** The gate's first step, run for real under bash with a given ref, version and mode. */
function runGuard(ref: string, version: string, mode = "release", n = "1") {
  const doc = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/release.yml"), "utf8")) as any;
  const guard = doc.jobs.gate.steps[0];
  const dir = tmp();
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", guard.run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", REF: ref, VERSION: version, MODE: mode, SHA, N: n, CANDIDATE_RUN_ID: "", GITHUB_OUTPUT: output },
  });
}

test("candidate mode admits only a named branch ref, at 1.0.3 or a 1.0.3-rc.N plumbing version", () => {
  for (const ref of ["refs/heads/release/1.0.3-rc.1", "refs/heads/feat/OCORE-40-pack", "refs/heads/main"])
    expect(runGuard(ref, "1.0.3-rc.1", "candidate").status, ref).toBe(0);
  for (const ref of ["refs/tags/v1.0.3-rc.1", "refs/tags/1.0.3-rc.1", "refs/pull/1/merge", "refs/heads", ""])
    expect(runGuard(ref, "1.0.3-rc.1", "candidate").status, JSON.stringify(ref)).toBe(1);
  // OCORE-43 (Q1 A): the qualifying candidate packs at exactly 1.0.3; an rc is plumbing.
  expect(runGuard("refs/heads/x", "1.0.3", "candidate").status).toBe(0);
  // B2: a candidate dispatch carries its label N; without it the guard refuses.
  expect(runGuard("refs/heads/x", "1.0.3", "candidate", "").status).toBe(1);
  expect(runGuard("refs/heads/x", "1.0.3", "candidate", "0").status).toBe(1);
  expect(runGuard("refs/heads/x", "1.0.3", "candidate", "x").status).toBe(1);
  for (const version of ["1.0.3-rc.0", "1.0.3-rc.01", "1.0.02", ""])
    expect(runGuard("refs/heads/x", version, "candidate").status, version).toBe(1);
  // A mode outside the choice refuses, and release mode still admits only main.
  expect(runGuard("refs/heads/main", "1.0.3", "pack-only").status).toBe(1);
  expect(runGuard("refs/heads/main", "", "release").status).toBe(1);
  expect(runGuard("refs/heads/dev", "1.0.3-rc.1", "release").status).toBe(1);
});

test("the workflow's version guard accepts good versions and refuses a newline-smuggled one", () => {
  const doc = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/release.yml"), "utf8")) as any;
  // The bash literal is the same grammar as the manifest preparer's.
  const literal = /\[\[ \$VERSION =~ (\S+) \]\]/.exec(doc.jobs.gate.steps[0].run)?.[1];
  expect(literal).toBe(RELEASE_VERSION.source);
  for (const good of ["1.0.3", "1.0.3-rc.1", "1.0.3-rc.12"])
    expect(runGuard("refs/heads/main", good).status, good).toBe(0);
  for (const bad of ["1.0.3\nx", "1.0.3\n", "1.0.3-rc.0", "1.0.3-rc.01", "x1.0.3", "1.0.02", ""])
    expect(runGuard("refs/heads/main", bad).status, JSON.stringify(bad)).toBe(1);
  expect(runGuard("refs/heads/dev", "1.0.3").status).toBe(1);
});

test("an untrusted ref or version cannot start a second workflow command", () => {
  const hostile = runGuard("refs/heads/x\n::error::forged %0A", "1.0.3");
  expect(hostile.status).toBe(1);
  const lines = hostile.stdout.split("\n").filter((line) => line !== "");
  expect(lines.length).toBe(1);
  expect(lines[0]).toStartWith("::error::release.yml must be dispatched from main");
  expect(lines[0]).not.toContain("\n");
  expect(lines[0]).toContain("%250A");
});

test("the release scripts refuse a missing argument or flag, and each refusal sits beside a good run", () => {
  const node = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, args, {
      encoding: "utf8",
      cwd: root,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
  // check-package --release with no value. Its green case is the function-level
  // `assertManifest(copy, { release })` test above: a CLI run needs a built dist, which
  // `bun test` runs before in CI.
  const noValue = node(["scripts/check-package.mjs", "--release"]);
  expect(noValue.status).not.toBe(0);
  expect(noValue.stderr).toContain("--release needs a version");
  // prepare-release-manifest with no version refuses before it writes anything.
  const before = readFileSync(join(root, "package.json"), "utf8");
  const noVersion = node(["scripts/prepare-release-manifest.mjs"]);
  expect(noVersion.status).not.toBe(0);
  expect(readFileSync(join(root, "package.json"), "utf8")).toBe(before);
  // The assert-npm-stage CLI: exit 1 without the command, 0 with it.
  const dir = tmp();
  try {
  const fake = (name: string, code: number) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\nexit ${code}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const without = node(["scripts/assert-npm-stage.mjs"], { NPM_BIN: fake("no", 1) });
  expect(without.status).toBe(1);
  expect(without.stderr).toContain("no 'npm stage' command");
  expect(node(["scripts/assert-npm-stage.mjs"], { NPM_BIN: fake("yes", 0) }).status).toBe(0);
  // prove-run usage: each flag missing in turn exits 2.
  const flags: Array<[string, string]> = [
    ["--runs-json", join(dir, "x.json")],
    ["--path", ".github/workflows/ci.yml"],
    ["--event", "push"],
    ["--head-repository", "opum-ai/opum-core"],
    ["--head-sha", SHA],
  ];
  writeFileSync(join(dir, "x.json"), JSON.stringify([goodRun]));
  const full = flags.flat();
  expect(node(["scripts/prove-run.mjs", ...full]).status).toBe(0);
  for (let i = 0; i < flags.length; i += 1) {
    const missing = flags.filter((_, j) => j !== i).flat();
    expect(node(["scripts/prove-run.mjs", ...missing]).status, flags[i]?.[0]).toBe(2);
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
