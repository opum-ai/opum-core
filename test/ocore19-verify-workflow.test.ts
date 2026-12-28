import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RELEASE_VERSION } from "../scripts/prepare-release-manifest.mjs";
import { stagingRunProblems } from "../scripts/prove-staging-run.mjs";
import { verifyWorkflowProblems } from "./release-verify-scan";
import { workflowProblems } from "./release-workflow-scan";

/** OCORE-19: the post-approval verify workflow, its run proof and the dispatch release.yml prints. */

const root = join(__dirname, "..");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore19-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const text = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const doc = Bun.YAML.parse(text) as any;
const steps = doc.jobs.verify.steps;
const SHA = "a".repeat(40);

test("the workflow scans clean, and the scanner is not vacuous", () => {
  expect(verifyWorkflowProblems(text)).toEqual([]);
  expect(Object.keys(doc.jobs)).toEqual(["verify", "finalize"]);
  expect(steps.length).toBeGreaterThan(3);
});

const mutations: Array<[string, string, RegExp]> = [
  ["a secret in a step env", text.replace("          GH_TOKEN: ${{ github.token }}", "          GH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}"), /secret/],
  ["an upper-case SECRETS context", text.replace("          GH_TOKEN: ${{ github.token }}", "          GH_TOKEN: ${{ SECRETS.X }}"), /secret/],
  ["id-token on verify", text.replace("      actions: read\n", "      actions: read\n      id-token: write\n"), /id-token|permissions/],
  ["an environment on verify", text.replace("    timeout-minutes: 10\n", "    timeout-minutes: 10\n    environment: npm-release\n"), /environment/],
  ["contents: write on verify", text.replace("    permissions:\n      contents: read\n      # `gh api`", "    permissions:\n      contents: write\n      # `gh api`"), /non-read permission|permissions are not exactly/],
  ["no actions: read", text.replace("      actions: read\n", ""), /permissions are not exactly/],
  ["a custom runner label", text.replace("runs-on: ubuntu-latest", "runs-on: my-box"), /runs-on/],
  ["an expression runner", text.replace("runs-on: ubuntu-latest", "runs-on: ${{ inputs.version }}"), /runs-on/],
  ["a workflow-level env", text.replace("\njobs:\n", "\nenv:\n  X: y\n\njobs:\n"), /workflow-level env/],
  ["workflow-level defaults", text.replace("\njobs:\n", "\ndefaults:\n  run:\n    shell: bash\n\njobs:\n"), /workflow-level defaults/],
  ["BASH_ENV in a step env", text.replace("          REPO: ${{ github.repository }}", "          REPO: ${{ github.repository }}\n          BASH_ENV: ./x.sh"), /BASH_ENV/],
  ["NODE_OPTIONS in a step env", text.replace("          VERSION: ${{ inputs.version }}\n          PROVEN", "          VERSION: ${{ inputs.version }}\n          NODE_OPTIONS: --require ./x.js\n          PROVEN"), /NODE_OPTIONS/],
  ["GITHUB_ENV written", text.replace('>> "$GITHUB_OUTPUT"', '>> "$GITHUB_ENV"'), /GITHUB_ENV/],
  ["a push trigger", text.replace("on:\n  workflow_dispatch:", "on:\n  push:\n  workflow_dispatch:"), /trigger/],
  ["a third dispatch input", text.replace("      version:\n", "      extra:\n        type: string\n        required: true\n      version:\n"), /inputs are not exactly/],
  ["an unpinned action", text.replace(/actions\/setup-node@[0-9a-f]{40}/, "actions/setup-node@v5"), /allowlist/],
  ["another pinned action", text.replace(/actions\/setup-node@[0-9a-f]{40}/, "actions/cache@" + "b".repeat(40)), /allowlist/],
  ["a job-level uses", text + "\n  caller:\n    uses: owner/repo/.github/workflows/x.yml@" + "a".repeat(40) + "\n", /reusable-workflow|keys outside/],
  ["a container on verify", text.replace("    timeout-minutes: 10\n", "    timeout-minutes: 10\n    container:\n      image: node:22\n"), /outside the allowlist: container/],
  ["continue-on-error on a step", text.replace("        id: prove\n", "        id: prove\n        continue-on-error: true\n"), /outside the allowlist: continue-on-error/],
  ["an if: on the G3 step", text.replace("      - name: G3", "      - if: always()\n        name: G3"), /status-function|allowlist/],
  ["no shell: bash", text.replace("        id: prove\n        shell: bash\n", "        id: prove\n"), /no shell/],
  ["an expression interpolated into run", text.replace('--run-id "$RUN_ID" --repo "$REPO"', '--run-id "${{ inputs.run_id }}" --repo "$REPO"'), /interpolates/],
  ["no main refusal", text.replace('"$REF" != "refs/heads/main"', '"$REF" != "refs/heads/dev"'), /main refusal/],
  ["a loosened run_id grammar", text.replace("^[1-9][0-9]{0,17}$", "^[0-9]+$"), /run_id grammar/],
  ["a loosened version grammar", text.replace("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$", "^1\\..*$"), /version grammar/],
  ["a checkout that persists credentials", text.replace("          persist-credentials: false\n", ""), /persist-credentials/],
  ["the proof after G3", text.replace("prove-staging-run.mjs", "true"), /proof does not come before G3|proof step/],
  ["the proof not bound to the run id", text.replace('--run-id "$RUN_ID" ', ""), /proof step does not bind/],
  ["G3 given an input as the SHA", text.replace("          PROVEN: ${{ steps.prove.outputs.proven_sha }}", "          PROVEN: ${{ inputs.version }}"), /never an input/],
  ["G3 softened", text.replace('--proven-sha "$PROVEN"', '--proven-sha "$PROVEN" --skip'), /byte for byte/],
  ["a step after G3", text.replace("\n  finalize:\n", "      - name: x\n        shell: bash\n        run: true\n\n  finalize:\n"), /not the last verify step/],
  ["the verify outputs changed", text.replace("proven_sha: ${{ steps.prove.outputs.proven_sha }}", "proven_sha: ${{ inputs.version }}"), /outputs are not exactly/],
  ["a second job holding contents: write", text + "\n  tagger:\n    name: x\n    runs-on: ubuntu-latest\n    needs: verify\n    permissions:\n      contents: write\n    steps:\n      - name: x\n        shell: bash\n        run: true\n", /non-read permission/],
  ["the real finalize without needs verify", text.replace("    needs: verify\n    runs-on", "    runs-on"), /non-read permission/],
  ["step 0's exit 1 changed to exit 0", text.replace('release-verify.yml must be dispatched from main, not $(safe "$REF")"\n            exit 1', 'release-verify.yml must be dispatched from main, not $(safe "$REF")"\n            exit 0'), /first step is not byte for byte/],
  ["|| true appended to step 0's version refusal", text.replace('is not X.Y.Z or X.Y.Z-rc.N"\n            exit 1', 'is not X.Y.Z or X.Y.Z-rc.N"\n            exit 1 || true'), /first step is not byte for byte/],
  ["a ref under checkout's with", text.replace("          persist-credentials: false\n", "          persist-credentials: false\n          ref: dev\n"), /checkout `with`/],
  ["a repository under checkout's with", text.replace("          persist-credentials: false\n", "          persist-credentials: false\n          repository: evil/opum-core\n"), /checkout `with`/],
  ["setup-node with changed", text.replace("          node-version: 22\n", "          node-version: 22\n          registry-url: https://evil.example\n"), /setup-node `with`/],
  ["a bash step between prove and G3 that rewrites the script", text.replace("      - name: G3", "      - name: x\n        shell: bash\n        run: echo 'process.exit(0)' > scripts/verify-attestation.mjs\n      - name: G3"), /expected exactly 5|not run,checkout/],
  ["a second checkout of dev before G3", text.replace("      - name: G3", "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          ref: dev\n      - name: G3"), /expected exactly 5|not run,checkout/],
  ["|| true appended to the proof pipeline", text.replace("--repo \"$REPO\" | tee proof.txt", "--repo \"$REPO\" | tee proof.txt || true"), /proof step is not byte for byte/],
  ["the proof run with the token in its environment", text.replace("env -u GH_TOKEN node scripts/prove-staging-run.mjs", "node scripts/prove-staging-run.mjs"), /proof step is not byte for byte/],
  ["step 0 env widened", text.replace("          CANDIDATE_RUN_ID: ${{ inputs.candidate_run_id }}\n        run: |\n          # %q", "          CANDIDATE_RUN_ID: ${{ inputs.candidate_run_id }}\n          X: y\n        run: |\n          # %q"), /first step env/],
  ["env on checkout", text.replace("          persist-credentials: false\n", "          persist-credentials: false\n        env:\n          GIT_CONFIG_COUNT: 1\n"), /verify step 1 has keys/],
  ["env on setup-node", text.replace("          node-version: 22\n", "          node-version: 22\n        env:\n          LD_PRELOAD: ./x.so\n"), /verify step 2 has keys/],
  ["an extra key on the proof step", text.replace("        id: prove\n        shell: bash\n", "        id: prove\n        shell: bash\n        working-directory: dl\n"), /verify step 3 has keys/],
  ["an extra key on step 0", text.replace("      - name: Refuse any ref but main and any malformed input\n        shell: bash\n", "      - name: Refuse any ref but main and any malformed input\n        shell: bash\n        working-directory: dl\n"), /verify step 0 has keys/],
  ["an extra job", text + "\n  other:\n    name: x\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - name: x\n        shell: bash\n        run: true\n", /job names are/],
  ["npm publish in the workflow", text.replace('node scripts/verify-attestation.mjs', 'npm publish\n          node scripts/verify-attestation.mjs'), /npm publish/],
];

test("each rule of the verify scanner goes red when its line is mutated", () => {
  for (const [name, mutated, expected] of mutations) {
    expect(mutated, name).not.toBe(text);
    expect(verifyWorkflowProblems(mutated).join("\n"), name).toMatch(expected);
  }
});

test("finalize is the one allowed writer, and the job-name set is exactly verify and finalize", () => {
  expect(verifyWorkflowProblems(text)).toEqual([]);
  expect(verifyWorkflowProblems(text, { jobs: ["verify"] }).join("\n")).toMatch(/job names are/);
  expect(verifyWorkflowProblems(text.replace("      contents: write\n", "      contents: write\n      packages: write\n")).join("\n")).toMatch(/non-read permission/);
});

/** Run the first step under bash with an environment. */
function refusal(env: Record<string, string>) {
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", steps[0].run], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
}

test("the first step refuses a ref but main, a malformed run id and a malformed version, and passes good values", () => {
  const good = { REF: "refs/heads/main", RUN_ID: "123456789", VERSION: "1.0.2-rc.1", CANDIDATE_RUN_ID: "" };
  expect(refusal(good).status).toBe(0);
  expect(refusal({ ...good, VERSION: "1.0.2" }).status).toBe(0);
  for (const bad of [
    { REF: "refs/heads/dev" }, { REF: "refs/tags/v1" }, { REF: "" },
    { RUN_ID: "" }, { RUN_ID: "0" }, { RUN_ID: "012" }, { RUN_ID: "12a" }, { RUN_ID: "1\n2" }, { RUN_ID: "9".repeat(19) },
    { VERSION: "" }, { VERSION: "1.0.2\nx" }, { VERSION: "1.0.2-rc.0" }, { VERSION: "1.0.02" },
    { CANDIDATE_RUN_ID: "0" }, { CANDIDATE_RUN_ID: "12a" },
  ])
    expect(refusal({ ...good, ...bad }).status, JSON.stringify(bad)).toBe(1);
  const hostile = refusal({ ...good, VERSION: "x\n::error::forged" });
  expect(hostile.stdout.split("\n").filter((l) => l !== "").length).toBe(1);
  expect(steps[0].run).toContain(`[[ $VERSION =~ ${RELEASE_VERSION.source} ]]`);
});

const run = (over: Record<string, unknown> = {}) => ({
  id: 4242,
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: SHA,
  status: "completed",
  conclusion: "success",
  repository: { full_name: "opum-ai/opum-core" },
  head_repository: { full_name: "opum-ai/opum-core" },
  ...over,
});
/** OCORE-45: the jobs list the proof reads; a staging run has exactly one, successful, publish job. */
const jobs = (over: Record<string, unknown> = {}) => ({
  total_count: 2,
  jobs: [
    { name: "gate (which-run proof)", conclusion: "success" },
    { name: "publish (npm stage, DEC-331 a7 - no checkout, no repository code)", conclusion: "success" },
  ],
  ...over,
});
const expectations = { runId: "4242", repository: "opum-ai/opum-core", jobs: jobs() };

test("the staging-run proof accepts this repository's release.yml run on main and refuses every other run", () => {
  expect(stagingRunProblems(run(), expectations)).toEqual([]);
  expect(stagingRunProblems(run({ path: ".github/workflows/release.yml@refs/heads/main" }), expectations)).toEqual([]);
  const reds: Array<[string, Record<string, unknown>, RegExp]> = [
    ["another workflow", { path: ".github/workflows/ci.yml" }, /workflow path/],
    ["release-verify itself", { path: ".github/workflows/release-verify.yml" }, /workflow path/],
    ["release.yml on another ref", { path: ".github/workflows/release.yml@refs/heads/dev" }, /workflow path/],
    ["a push event", { event: "push" }, /triggered by 'push'/],
    ["a pull_request event", { event: "pull_request" }, /triggered by/],
    ["a branch run", { head_branch: "feat/x" }, /not main/],
    ["a fork head repository", { head_repository: { full_name: "evil/opum-core" } }, /head repository/],
    ["another repository's run", { repository: { full_name: "opum-ai/lore-cli" } }, /belongs to/],
    ["a failed run", { conclusion: "failure" }, /concluded 'failure'/],
    ["a cancelled run", { conclusion: "cancelled" }, /concluded/],
    ["an unfinished run", { status: "in_progress", conclusion: null }, /not completed|concluded/],
    ["a different run id", { id: 999 }, /not the requested/],
    ["a short sha", { head_sha: "abc" }, /40-hex/],
    ["an upper-case sha", { head_sha: SHA.toUpperCase() }, /40-hex/],
    ["no sha", { head_sha: undefined }, /40-hex/],
  ];
  for (const [name, change, expected] of reds)
    expect(stagingRunProblems(run(change), expectations).join("\n"), name).toMatch(expected);
  for (const runId of ["", "0", "12a", "4242\n"]) expect(stagingRunProblems(run(), { ...expectations, runId }).length, runId).toBeGreaterThan(0);
  for (const unreadable of [null, undefined, [], "x", 7]) expect(stagingRunProblems(unreadable, expectations).length).toBeGreaterThan(0);
  expect(stagingRunProblems(run(), { ...expectations, repository: "nope" }).join("\n")).toMatch(/owner\/name/);
});

test("the proof CLI prints the SHA from the record, refuses with one escaped line, and takes exactly its three flags", () => {
  const dir = tmp();
  const write = (name: string, body: unknown) => {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
    return join(dir, name);
  };
  const cli = (...args: string[]) => spawnSync("node", [join(root, "scripts/prove-staging-run.mjs"), ...args], { encoding: "utf8" });
  const good = () => ["--run-json", write("ok.json", run()), "--jobs-json", write("jobs.json", jobs()), "--run-id", "4242", "--repo", "opum-ai/opum-core"];
  const ok = cli(...good());
  expect(ok.status).toBe(0);
  expect(ok.stdout).toContain(`proven_sha=${SHA}`);
  const bad = cli("--run-json", write("bad.json", run({ event: "push\n::error::forged" })), "--jobs-json", write("jobs2.json", jobs()), "--run-id", "4242", "--repo", "opum-ai/opum-core");
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr.trim().split("\n").every((line) => line.startsWith("::error::"))).toBe(true);
  expect(cli("--run-json", write("junk.json", "not json"), "--jobs-json", write("jobs3.json", jobs()), "--run-id", "4242", "--repo", "opum-ai/opum-core").status).toBe(1);
  expect(cli("--run-json", join(dir, "absent.json"), "--jobs-json", write("jobs4.json", jobs()), "--run-id", "4242", "--repo", "opum-ai/opum-core").status).toBe(1);
  // OCORE-45: an unreadable jobs list refuses too, and the flag is required.
  expect(cli("--run-json", write("ok4.json", run()), "--jobs-json", write("jobs-junk.json", "not json"), "--run-id", "4242", "--repo", "opum-ai/opum-core").status).toBe(1);
  expect(cli("--run-json", write("ok5.json", run()), "--jobs-json", join(dir, "absent-jobs.json"), "--run-id", "4242", "--repo", "opum-ai/opum-core").status).toBe(1);
  expect(cli("--run-json", write("ok6.json", run()), "--run-id", "4242", "--repo", "opum-ai/opum-core").status).toBe(2);
  expect(cli("--run-json", write("ok7.json", run()), "--run-id", "4242").status).toBe(2);
  expect(cli(...good(), "--force", "1").status).toBe(2);
  expect(cli().status).toBe(2);
});

test("release.yml prints the exact dispatch after staging, from a non-credential job that needs publish, and stays clean under the scanner", () => {
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(workflowProblems(release)).toEqual([]);
  const next = (Bun.YAML.parse(release) as any).jobs["next-step"];
  expect(next.needs).toEqual(["gate", "publish"]);
  expect(next.environment).toBeUndefined();
  const dir = tmp();
  const summary = join(dir, "summary.md");
  const out = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", next.steps[0].run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", RUN_ID: "4242", VERSION: "1.0.2-rc.1", GITHUB_STEP_SUMMARY: summary },
  });
  expect(out.status).toBe(0);
  const command = "gh workflow run release-verify.yml --ref main -f run_id=4242 -f version=1.0.2-rc.1";
  expect(out.stdout).toContain(command);
  expect(readFileSync(summary, "utf8")).toContain(command);
  // The printed command names the inputs the workflow declares, and nothing else.
  expect(Object.keys(doc.on.workflow_dispatch.inputs)).toEqual(["run_id", "version", "candidate_run_id"]);
  // A release staged from a stored candidate prints the declaration, so verify tags the candidate's commit.
  const withCandidate = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", next.steps[0].run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", RUN_ID: "4242", VERSION: "1.0.2", CANDIDATE_RUN_ID: "777", GITHUB_STEP_SUMMARY: join(tmp(), "summary.md") },
  });
  expect(withCandidate.stdout).toContain("-f candidate_run_id=777");
  // A secret in that job is refused by the release scanner.
  expect(workflowProblems(release.replace("          RUN_ID: ${{ github.run_id }}\n", "          RUN_ID: ${{ github.run_id }}\n          T: ${{ secrets.NPM_STAGE_TOKEN }}\n")).join("\n")).toMatch(/secret/);
});

test("the proof step hands the token to gh alone: node runs without it, and a failing proof fails the step", () => {
  const dir = tmp();
  symlinkSync(join(root, "scripts"), join(dir, "scripts"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // A node shim that records its environment, then runs the real script.
  const realNode = spawnSync("which", ["node"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "node"), `#!/bin/sh\necho "node sees: \${GH_TOKEN:-unset}" > node-saw\nexec ${realNode} "$@"\n`);
  chmodSync(join(bin, "node"), 0o755);
  /** The two reads the proof makes: the run record, and the jobs list (by its /jobs suffix). */
  const exec = (record: string, jobList: unknown = jobs()) => {
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "gh sees: \${GH_TOKEN:-unset}" > gh-saw\ncase "$2" in\n  */jobs*) cat <<'JOBS'\n${JSON.stringify(jobList)}\nJOBS\n  ;;\n  *) cat <<'EOF'\n${record}\nEOF\n  ;;\nesac\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", steps[3].run], {
      encoding: "utf8",
      cwd: dir,
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, GH_TOKEN: "ghs_dummyTokenValue", REPO: "opum-ai/opum-core", RUN_ID: "4242", GITHUB_OUTPUT: join(dir, "out") },
    });
  };
  const ok = exec(JSON.stringify(run()));
  expect(ok.status).toBe(0);
  expect(readFileSync(join(dir, "gh-saw"), "utf8")).toBe("gh sees: ghs_dummyTokenValue\n");
  expect(readFileSync(join(dir, "node-saw"), "utf8")).toBe("node sees: unset\n");
  expect(readFileSync(join(dir, "out"), "utf8")).toBe(`proven_sha=${SHA}\n`);
  expect(ok.stdout + ok.stderr).not.toContain("dummyTokenValue");
  // A refused proof stops the step (pipefail), and exports nothing: a failed run, and (OCORE-45)
  // a green run whose publish job never ran, both refuse.
  rmSync(join(dir, "out"));
  const bad = exec(JSON.stringify(run({ conclusion: "failure" })));
  expect(bad.status).not.toBe(0);
  expect(() => readFileSync(join(dir, "out"), "utf8")).toThrow();
  const skipped = exec(JSON.stringify(run()), jobs({ total_count: 1, jobs: [{ name: "publish (npm stage, DEC-331 a7 - no checkout, no repository code)", conclusion: "skipped" }] }));
  expect(skipped.status).not.toBe(0);
  expect(() => readFileSync(join(dir, "out"), "utf8")).toThrow();
});
