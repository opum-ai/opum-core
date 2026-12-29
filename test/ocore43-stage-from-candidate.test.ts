import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { buildCandidateReceipt, sha512Integrity } from "../scripts/candidate-receipt.mjs";
import { candidateRunProblems, candidateShaProblems, candidateStagingProblems, reachableProblems } from "../scripts/verify-candidate.mjs";
import { releaseReceiptProblems, verifyReleaseReceipt, RELEASE_WORKFLOW_PATH } from "../scripts/verify-release-receipt.mjs";
import { CANDIDATE_STAGE_STEP_NAME, PACKAGE_JOB_NAME, declarationProblems } from "../scripts/check-candidate-declaration.mjs";
import { PACKAGE_BODY, PROOF_RUN, workflowProblems } from "./release-workflow-scan";
import { verifyWorkflowProblems } from "./release-verify-scan";
import { candidateTarball } from "./tar-fixtures";

/**
 * OCORE-43 (DEC-317 (a13) Q2 A, and Q1 A): release-from-candidate stages the STORED candidate
 * bytes, verified against the receipt and the candidate's own signed attestation, and only where
 * the release run's head M equals the candidate's commit S (DEC-317 (a47), OCORE-76). Each refusal
 * below is red beside a clean case, and each workflow rule the change adds is mutated red beside
 * the clean files.
 */

const root = join(__dirname, "..");
const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const verify = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore43-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const S = "a".repeat(40);
const M = "b".repeat(40);
const VERSION = "1.0.3";
const NAME = "@opum-ai/core";
const FILENAME = "opum-ai-core-1.0.3.tgz";

/** A staged candidate directory: exactly the tarball, and a receipt whose integrity is its digest. */
function staged(bytes: Buffer | string = candidateTarball({ name: NAME, version: VERSION })) {
  const dir = tmp();
  const tarball = join(dir, FILENAME);
  writeFileSync(tarball, bytes);
  const integrity = sha512Integrity(readFileSync(tarball));
  return { dir, tarball, integrity };
}

function receipt(over: Record<string, unknown> = {}, integrity = staged().integrity) {
  return {
    repository: "opum-ai/opum-core",
    workflow: RELEASE_WORKFLOW_PATH,
    run_id: 4242,
    run_attempt: 1,
    ref: "refs/heads/main",
    sha: S,
    rc: 1,
    tarballs: [{ name: NAME, version: VERSION, filename: FILENAME, integrity, attestation_id: "12345" }],
    ...over,
  };
}

const staging = (over: Record<string, unknown> = {}) => {
  const { tarball, integrity } = staged();
  return { receipt: receipt(over, integrity), input: { tarball, repository: "opum-ai/opum-core", runId: "4242", sha: M, version: VERSION } };
};

test("a stored candidate packed at the release version is accepted; every other shape refuses", () => {
  {
    const { receipt: r, input } = staging();
    expect(candidateStagingProblems(r, input)).toEqual([]);
  }
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a receipt for another repository", { repository: "opum-ai/opum-tasks" }, /belongs to/],
    ["a receipt from another workflow", { workflow: ".github/workflows/ci.yml" }, /was not packed by release\.yml/],
    ["a receipt for another run", { run_id: 999 }, /not the requested/],
    ["a receipt from a tag", { ref: "refs/tags/v1.0.3" }, /named branch/],
    ["a receipt with an extra key", { extra: true }, /receipt keys/],
    ["a receipt with two tarballs", { tarballs: [{ name: NAME, version: VERSION, filename: FILENAME, integrity: "sha512-" + "A".repeat(86) + "==", attestation_id: "1" }, { name: NAME, version: VERSION, filename: FILENAME, integrity: "sha512-" + "A".repeat(86) + "==", attestation_id: "1" }] }, /expected exactly 1/],
    ["an rc tarball version", { tarballs: [{ name: NAME, version: "1.0.3-rc.1", filename: "opum-ai-core-1.0.3-rc.1.tgz", integrity: "sha512-" + "A".repeat(86) + "==", attestation_id: "1" }] }, /not the release version/],
    ["a missing attestation id", { tarballs: [{ name: NAME, version: VERSION, filename: FILENAME, integrity: "sha512-" + "A".repeat(86) + "==" }] }, /tarball entry keys/],
    ["a blank attestation id", { tarballs: [{ name: NAME, version: VERSION, filename: FILENAME, integrity: "sha512-" + "A".repeat(86) + "==", attestation_id: "" }] }, /attestation_id/],
  ];
  for (const [label, change, re] of bad) {
    const { receipt: r, input } = staging(change);
    expect(candidateStagingProblems(r, input).join("\n"), label).toMatch(re);
  }
});

test("the stored bytes must hash to the receipt's integrity, and the directory must hold only them", () => {
  const { tarball, integrity } = staged("the real bytes");
  const r = receipt({}, sha512Integrity("different bytes"));
  expect(candidateStagingProblems(r, { tarball, repository: "opum-ai/opum-core", runId: "4242", sha: M, version: VERSION }).join("\n")).toMatch(/is not the receipt's integrity/);
  // A second file in the candidate's directory is not ours.
  const dir = tmp();
  writeFileSync(join(dir, FILENAME), "x");
  writeFileSync(join(dir, "SHA512.txt"), "x sha512-y\n");
  const ok = receipt({}, sha512Integrity("x"));
  expect(candidateStagingProblems(ok, { tarball: join(dir, FILENAME), repository: "opum-ai/opum-core", runId: "4242", sha: M, version: VERSION }).join("\n")).toMatch(/candidate directory holds/);
  expect(integrity.length).toBeGreaterThan(0);
  // An rc release version can never stage a stored candidate (Q1 A).
  const { receipt: rc, input } = staging();
  expect(candidateStagingProblems(rc, { ...input, version: "1.0.3-rc.1" }).join("\n")).toMatch(/only a qualifying X\.Y\.Z candidate/);
});

test("the candidate's own run record must be this repository's release.yml at S, or every mismatch refuses", () => {
  const clean = {
    id: 4242,
    path: ".github/workflows/release.yml",
    repository: { full_name: "opum-ai/opum-core" },
    head_repository: { full_name: "opum-ai/opum-core" },
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_sha: S,
    head_branch: "main",
    run_attempt: 1,
  };
  const receiptFixture = receipt();
  expect(candidateRunProblems(clean, { repository: "opum-ai/opum-core", receipt: receiptFixture })).toEqual([]);
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["another workflow file", { path: ".github/workflows/ci.yml" }, /workflow path/],
    ["another repository", { repository: { full_name: "opum-ai/opum-tasks" } }, /belongs to/],
    ["a fork head", { head_repository: { full_name: "evil/opum-core" } }, /head repository/],
    ["a pull_request event", { event: "pull_request" }, /triggered by/],
    ["a failed run", { conclusion: "failure" }, /completed\/success/],
    ["an unfinished run", { status: "in_progress", conclusion: null }, /completed\/success/],
    ["a different commit", { head_sha: M }, /head_sha/],
    ["a different branch", { head_branch: "dev" }, /head_branch/],
    ["another attempt", { run_attempt: 2 }, /attempt/],
    ["no id", { id: 0 }, /id/],
  ];
  for (const [label, change, re] of bad) expect(candidateRunProblems({ ...clean, ...change }, { repository: "opum-ai/opum-core", receipt: receiptFixture }).join("\n"), label).toMatch(re);
  for (const unreadable of [null, [], "x", 7]) expect(candidateRunProblems(unreadable, { repository: "opum-ai/opum-core", receipt: receiptFixture }).length).toBeGreaterThan(0);
});

test("the release commit must equal the candidate's commit; an accepted ancestor is now refused", () => {
  expect(candidateShaProblems(S, S)).toEqual([]);
  // S behind M on main was accepted before DEC-317 (a47).
  const refused = candidateShaProblems(S, M).join("\n");
  for (const part of [S, M, "S != M", "Pack a new candidate from the release commit."]) expect(refused).toContain(part);
  expect(candidateShaProblems("short", M).join("\n")).toMatch(/40 lowercase hex/);
  expect(candidateShaProblems(S, undefined).join("\n")).toMatch(/40 lowercase hex/);
});

test("M must be reachable from main, and unreadable graph data refuses", () => {
  expect(reachableProblems(M, "origin/main", () => ({ status: 0 }))).toEqual([]);
  expect(reachableProblems(M, "origin/main", () => ({ status: 1 })).join("\n")).toMatch(/M, the staging head, .* is not reachable from origin\/main/);
  expect(reachableProblems(M, "origin/main", () => undefined as never).join("\n")).toMatch(/returned no result/);
  expect(reachableProblems(M, "origin/main", () => { throw new Error("git missing"); }).join("\n")).toMatch(/could not check/);
  expect(reachableProblems(M, "", () => ({ status: 0 })).join("\n")).toMatch(/no reachability ref/);
  expect(reachableProblems("short", "origin/main", () => ({ status: 0 })).join("\n")).toMatch(/40 lowercase hex/);
});

test("the release-side receipt binds S to the published bytes and refuses an rc or a different integrity", () => {
  const { integrity } = staged();
  expect(releaseReceiptProblems(receipt({}, integrity), { spec: `@opum-ai/core@${VERSION}`, servedIntegrity: integrity, stagingSha: S })).toEqual([]);
  const bad: Array<[string, Record<string, unknown>, string, RegExp]> = [
    ["an rc receipt", { tarballs: [{ name: NAME, version: "1.0.3-rc.1", filename: "opum-ai-core-1.0.3-rc.1.tgz", integrity: "sha512-" + "A".repeat(86) + "==", attestation_id: "1" }] }, `@opum-ai/core@${VERSION}`, /rc candidate can never qualify/],
    ["an rc spec", {}, "@opum-ai/core@1.0.3-rc.1", /only a qualifying X\.Y\.Z candidate/],
    ["another repository", { repository: "opum-ai/opum-tasks" }, `@opum-ai/core@${VERSION}`, /belongs to/],
  ];
  for (const [label, change, spec, re] of bad) {
    expect(releaseReceiptProblems(receipt(change, integrity), { spec, servedIntegrity: integrity, stagingSha: S }).join("\n"), label).toMatch(re);
  }
  // The served integrity is the binding, not the receipt's own claim.
  expect(releaseReceiptProblems(receipt({}, integrity), { spec: `@opum-ai/core@${VERSION}`, servedIntegrity: sha512Integrity("other"), stagingSha: S }).join("\n")).toMatch(/not the registry's served dist\.integrity/);
});

test("the registry read binds the receipt's integrity; a served mismatch or an unreadable registry refuses", async () => {
  const { integrity } = staged();
  const versionUrl = "https://registry.npmjs.org/@opum-ai%2fcore/1.0.3";
  const attestationUrl = "https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2fcore@1.0.3";
  const fetchJson = async (url: string) =>
    url === versionUrl
      ? { dist: { integrity, attestations: { url: attestationUrl } } }
      : { attestations: [] };
  const ok = await verifyReleaseReceipt({ receipt: receipt({}, integrity), spec: `@opum-ai/core@${VERSION}`, stagingSha: S, fetchJson });
  expect(ok.code).toBe(0);
  expect(ok.servedIntegrity).toBe(integrity);
  const wrong = await verifyReleaseReceipt({
    receipt: receipt({}, sha512Integrity("other bytes")),
    spec: `@opum-ai/core@${VERSION}`,
    stagingSha: S,
    fetchJson: async (url: string) => (url === versionUrl ? { dist: { integrity, attestations: { url: attestationUrl } } } : { attestations: [] }),
  });
  expect(wrong.code).toBe(1);
  const unreadable = await verifyReleaseReceipt({ receipt: receipt({}, integrity), spec: `@opum-ai/core@${VERSION}`, stagingSha: S, fetchJson: async () => { throw new Error("offline"); } });
  expect(unreadable.code).toBe(1);
});

// --- the workflow rules ---------------------------------------------------------------------------

const jobAt = (name: string) => release.indexOf(`\n  ${name}:\n`);
const inJob = (name: string, next: string, change: (job: string) => string) => {
  const at = jobAt(name);
  const stop = next === "" ? release.length : release.indexOf(`\n  ${next}:\n`);
  expect(at, name).toBeGreaterThan(-1);
  expect(stop, `${name} ends before ${next}`).toBeGreaterThan(at);
  return release.slice(0, at) + change(release.slice(at, stop)) + release.slice(stop);
};

test("the clean workflows scan clean, and the prove step's byte pin holds the whole proof", () => {
  expect(workflowProblems(release)).toEqual([]);
  expect(verifyWorkflowProblems(verify)).toEqual([]);
  const doc = Bun.YAML.parse(release) as any;
  expect(doc.jobs.gate.steps[3].run).toBe(PROOF_RUN);
  // N1: an empty proof must still fail the step.
  expect(workflowProblems(release.replace("--head-sha \"$SHA\" | tee proof.txt\n", "--head-sha \"$SHA\" | tee proof.txt || true\n")).join("\n")).toMatch(/which-run proof step is not byte for byte/);
});

test("every package-path, attestation and tag rule goes red when its line is mutated", () => {
  const mutations: Array<[string, string, RegExp]> = [
    ["a build step left running on the candidate path", inJob("package", "candidate", (job) => job.replace("        if: inputs.candidate_run_id == ''\n        shell: bash\n        run: |\n          bun install", "        shell: bash\n        run: |\n          bun install")), /package step 7 keys|package step 7 if/],
    ["the candidate path's receipt check replaced by a copy", inJob("package", "candidate", (job) => job.replace("          node scripts/verify-candidate.mjs \\\n", "          cp candidate-dl/opum-ai-core-${VERSION}.tgz release-out/ #\n")), /not byte for byte/],
    ["the release commit no longer given", inJob("package", "candidate", (job) => job.replace("  --sha \"$PROVEN\" \\\n", "")), /not byte for byte/],
    ["the M-on-main check dropped", inJob("package", "candidate", (job) => job.replace("  --head-reachable-from origin/main \\\n", "")), /not byte for byte/],
    ["the attestation verify removed", inJob("package", "candidate", (job) => job.replace(/      - name: Verify the stored bytes' signed attestation[\s\S]*?\n      - name: Upload the stored candidate's receipt/, "\n      - name: Upload the stored candidate's receipt")), /live steps|byte for byte/],
    ["the record step's exact-one-file check removed", inJob("package", "candidate", (job) => job.replace('          [ "$(find release-out -mindepth 1)" = "$tarball" ] || { echo "::error::release-out must hold exactly opum-ai-core-${VERSION}.tgz; refusing to upload extra or missing files"; exit 1; }\n', "")), /not byte for byte/],
    ["the candidate's attest step removed", inJob("candidate", "plan", (job) => job.replace(/      - name: Attest the packed bytes[\s\S]*?subject-path: candidate-out\/\*\.tgz\n/, "")), /live steps|candidate step/],
    ["the candidate's npm pin removed", inJob("candidate", "plan", (job) => job.replace("      - name: Install the exact npm pin the release packer uses (DEC-331, G2)\n        shell: bash\n        run: npm install -g npm@12.2.3 --ignore-scripts\n", "")), /live steps|candidate step/],
    ["the candidate's attestation widened to attestations only", inJob("candidate", "plan", (job) => job.replace("      id-token: write\n", "")), /permissions are not exactly/],
  ];
  for (const [label, mutated, re] of mutations) {
    expect(mutated, `${label} did not change the file`).not.toBe(release);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(re);
  }
});

test("the tag's commit cannot be taken from the run without the receipt, and the receipt step cannot be dropped", () => {
  const tagAtM = verify.replace('echo "tag_sha=$tag_sha" >> "$GITHUB_OUTPUT"', 'echo "tag_sha=$PROVEN" >> "$GITHUB_OUTPUT"');
  expect(tagAtM).not.toBe(verify);
  expect(verifyWorkflowProblems(tagAtM).join("\n")).toMatch(/not byte for byte/);
  const dropped = verify.replace(/      - name: Bind the tag's commit[\s\S]*?\n          fi\n/, "");
  expect(dropped).not.toBe(verify);
  expect(verifyWorkflowProblems(dropped).join("\n")).toMatch(/expected exactly 6|not run,checkout|last verify step/);
});

test("the package body pins both paths and every guard", () => {
  // The exact Want list is the contract; this is a spot check that it describes two paths.
  const guards = PACKAGE_BODY.map((want) => want.if ?? "-");
  expect(guards).toContain("inputs.candidate_run_id == ''");
  expect(guards).toContain("inputs.candidate_run_id != ''");
  expect(PACKAGE_BODY.filter((want) => want.if === "inputs.candidate_run_id != ''").length).toBe(5);
});

test("the declaration is cross-checked against the run's own jobs payload, both directions", () => {
  const jobs = (conclusion: string) => ({
    jobs: [{ name: PACKAGE_JOB_NAME, steps: [{ name: CANDIDATE_STAGE_STEP_NAME, conclusion }] }],
  });
  // Clean cases: a declared candidate with a successful stage step, and none with it skipped.
  expect(declarationProblems(jobs("success"), { candidateRunId: "4242" })).toEqual({ problems: [], declared: true });
  expect(declarationProblems(jobs("skipped"), { candidateRunId: "" })).toEqual({ problems: [], declared: false });
  // Red, direction one: declared, but the run did not stage a stored candidate.
  expect(declarationProblems(jobs("skipped"), { candidateRunId: "4242" }).problems.join("\n")).toMatch(/declared but the staging run's stored-candidate step concluded "skipped"/);
  // Red, direction two: the run staged a stored candidate, but none was declared.
  expect(declarationProblems(jobs("success"), { candidateRunId: "" }).problems.join("\n")).toMatch(/but no candidate_run_id was declared/);
  // A renamed or missing step refuses both ways: nothing can be cross-checked.
  expect(declarationProblems({ jobs: [{ name: PACKAGE_JOB_NAME, steps: [] }] }, { candidateRunId: "" }).problems.join("\n")).toMatch(/cannot be cross-checked/);
  expect(declarationProblems({ jobs: [{ name: PACKAGE_JOB_NAME, steps: [] }] }, { candidateRunId: "4242" }).problems.join("\n")).toMatch(/cannot be cross-checked/);
  for (const bad of ["0", "x", "4242\n"]) expect(declarationProblems(jobs("success"), { candidateRunId: bad }).problems.length, bad).toBeGreaterThan(0);
  for (const unreadable of [null, [], "x", { jobs: "x" }]) expect(declarationProblems(unreadable, { candidateRunId: "" }).problems.length).toBeGreaterThan(0);
});

test("the attestation's runInvocationURI is read from gh's real output shape (a committed fixture)", () => {
  const fixture = JSON.parse(readFileSync(join(root, "test/fixtures/gh-attestation-verify.json"), "utf8"));
  const uri = (results: any[]) => results.map((r) => r?.verificationResult?.signature?.certificate?.runInvocationURI);
  const real = uri(fixture)[0];
  // The shape gh actually emits: a parsed certificate summary carrying runInvocationURI.
  expect(typeof real).toBe("string");
  expect(real).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/[1-9][0-9]*\/attempts\/[1-9][0-9]*$/);
  // The workflow's exact predicate: any result's runInvocationURI equals the expected URI.
  const matches = (expected: string) => fixture.length >= 1 && fixture.some((r: any) => r?.verificationResult?.signature?.certificate?.runInvocationURI === expected);
  expect(matches(real)).toBe(true);
  const otherRun = real.replace(/runs\/[1-9][0-9]*/, "runs/99999999999");
  expect(matches(otherRun)).toBe(false);
  const otherAttempt = real.replace(/attempts\/[1-9][0-9]*$/, "attempts/10");
  expect(matches(otherAttempt)).toBe(false);
});

test("a declared candidate whose receipt names another run is refused", () => {
  const { integrity } = staged();
  expect(releaseReceiptProblems(receipt({}, integrity), { spec: `@opum-ai/core@${VERSION}`, servedIntegrity: integrity, stagingSha: S, candidateRunId: "4242" })).toEqual([]);
  expect(releaseReceiptProblems(receipt({}, integrity), { spec: `@opum-ai/core@${VERSION}`, servedIntegrity: integrity, stagingSha: S, candidateRunId: "999" }).join("\n")).toMatch(/not the declared candidate/);
  expect(releaseReceiptProblems(receipt({}, integrity), { spec: `@opum-ai/core@${VERSION}`, servedIntegrity: integrity, stagingSha: S, candidateRunId: "0" }).join("\n")).toMatch(/declared candidate run id/);
});

test("the CLI stages the stored bytes in a checkout whose HEAD is the candidate's commit", () => {
  const dir = tmp();
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "candidate");
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  const candidateDir = join(dir, "candidate-dl");
  mkdirSync(candidateDir);
  const tarball = join(candidateDir, FILENAME);
  writeFileSync(tarball, candidateTarball({ name: NAME, version: VERSION }));
  const receiptFile = join(dir, "candidate-receipt.json");
  const r = buildCandidateReceipt({
    repository: "opum-ai/opum-core",
    workflowRef: "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/main",
    runId: "4242",
    runAttempt: "1",
    ref: "refs/heads/main",
    sha,
    name: NAME,
    version: VERSION,
    tarball,
    integrity: sha512Integrity(readFileSync(tarball)),
    attestationId: "12345",
    rc: "1",
  });
  writeFileSync(receiptFile, JSON.stringify(r));
  const runFile = join(dir, "run.json");
  writeFileSync(
    runFile,
    JSON.stringify({
      id: 4242,
      path: ".github/workflows/release.yml",
      repository: { full_name: "opum-ai/opum-core" },
      head_repository: { full_name: "opum-ai/opum-core" },
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      head_sha: sha,
      head_branch: "main",
      run_attempt: 1,
    }),
  );
  const out = join(dir, "release-out");
  const run = (...extra: string[]) =>
    spawnSync(process.execPath, [join(root, "scripts/verify-candidate.mjs"), "--receipt", receiptFile, "--run-json", runFile, "--tarball", tarball, "--repository", "opum-ai/opum-core", "--run-id", "4242", "--sha", sha, "--version", VERSION, "--head-reachable-from", "HEAD", "--manifest", join(root, "package.json"), "--out", out], { cwd: dir, encoding: "utf8", ...extra });
  const ok = run();
  expect(ok.status, ok.stderr).toBe(0);
  expect(String(ok.stdout)).toContain(`tarball_sha512=${r.tarballs[0]!.integrity}`);
  expect(readFileSync(join(out, FILENAME)).equals(readFileSync(tarball))).toBe(true);
  // A second file beside the tarball refuses before anything is staged.
  writeFileSync(join(candidateDir, "SHA512.txt"), "x");
  const out2 = join(dir, "release-out-2");
  const refused = spawnSync(process.execPath, [join(root, "scripts/verify-candidate.mjs"), "--receipt", receiptFile, "--run-json", runFile, "--tarball", tarball, "--repository", "opum-ai/opum-core", "--run-id", "4242", "--sha", sha, "--version", VERSION, "--head-reachable-from", "HEAD", "--manifest", join(root, "package.json"), "--out", out2], { cwd: dir, encoding: "utf8" });
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("candidate directory holds");
  // main moved on after the candidate was packed: S is an ancestor of M, and nothing is staged.
  rmSync(join(candidateDir, "SHA512.txt"));
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "release");
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  expect(head).not.toBe(sha);
  const out3 = join(dir, "release-out-3");
  const moved = spawnSync(process.execPath, [join(root, "scripts/verify-candidate.mjs"), "--receipt", receiptFile, "--run-json", runFile, "--tarball", tarball, "--repository", "opum-ai/opum-core", "--run-id", "4242", "--sha", head, "--version", VERSION, "--head-reachable-from", "HEAD", "--manifest", join(root, "package.json"), "--out", out3], { cwd: dir, encoding: "utf8" });
  expect(moved.status).toBe(1);
  expect(moved.stderr).toContain(`the candidate was packed at ${sha}, but this release run is at ${head}. Pack a new candidate from the release commit.`);
  expect(existsSync(out3)).toBe(false);
});
