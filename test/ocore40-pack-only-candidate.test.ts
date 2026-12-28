import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { buildCandidateReceipt, candidateFilename, sha512Integrity } from "../scripts/candidate-receipt.mjs";
import { CANDIDATE_IF, RELEASE_ONLY_IF, workflowProblems } from "./release-workflow-scan";
import { candidateTarball } from "./tar-fixtures";

/**
 * OCORE-40: the pack-only candidate (DEC-317 Q11 and (a13)). The receipt is proved both ways -
 * the recomputed integrity is accepted and a mismatch refuses - and every workflow rule the
 * candidate contract adds is mutated red beside the clean file.
 */

const root = join(__dirname, "..");
const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore40-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const SHA = "a".repeat(40);
const SHA512 = `sha512-${"A".repeat(86)}==`;
const VERSION = "1.0.2-rc.1";
const NAME = "@opum-ai/core";

/** A fixture tarball named as `npm pack` names it; OCORE-55 makes the receipt read its manifest. */
function tarball(version = VERSION, name = NAME) {
  const dir = tmp();
  const file = join(dir, candidateFilename(name, version));
  writeFileSync(file, candidateTarball({ name, version }));
  return { file, integrity: sha512Integrity(readFileSync(file)) };
}

function goodInput(over: Record<string, unknown> = {}) {
  const { file, integrity } = tarball();
  return {
    repository: "opum-ai/opum-core",
    workflowRef: "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/release/1.0.2-rc.1",
    attestationId: "1234567",
    rc: "1",
    runId: "4242",
    runAttempt: "1",
    ref: "refs/heads/release/1.0.2-rc.1",
    sha: SHA,
    name: NAME,
    version: VERSION,
    tarball: file,
    integrity,
    ...over,
  };
}

test("the integrity is npm's dist.integrity form and is computed from the bytes", () => {
  expect(sha512Integrity("abc")).toBe(`sha512-${createHash("sha512").update("abc").digest("base64")}`);
  expect(sha512Integrity("abc")).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
  expect(candidateFilename(NAME, VERSION)).toBe("opum-ai-core-1.0.2-rc.1.tgz");
});

test("the receipt has exactly the contract's keys and carries the recomputed integrity", () => {
  const input = goodInput();
  const receipt = buildCandidateReceipt(input);
  expect(Object.keys(receipt)).toEqual(["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "rc", "tarballs"]);
  expect(receipt.repository).toBe("opum-ai/opum-core");
  expect(receipt.workflow).toBe(".github/workflows/release.yml");
  expect(receipt.run_id).toBe(4242);
  expect(receipt.run_attempt).toBe(1);
  expect(receipt.ref).toBe("refs/heads/release/1.0.2-rc.1");
  expect(receipt.sha).toBe(SHA);
  expect(receipt.rc).toBe(1);
  expect(receipt.tarballs).toEqual([{ name: NAME, version: VERSION, filename: "opum-ai-core-1.0.2-rc.1.tgz", integrity: input.integrity, attestation_id: "1234567" }]);
  // A JSON round trip keeps the shape a consumer reads.
  expect(JSON.parse(JSON.stringify(receipt))).toEqual(receipt);
});

test("every malformed receipt input refuses, beside the clean case", () => {
  expect(() => buildCandidateReceipt(goodInput())).not.toThrow();
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["repository", { repository: "opum-core" }, /owner\/name/],
    ["workflow_ref empty", { workflowRef: "" }, /workflow_ref/],
    ["workflow_ref a display name", { workflowRef: "Release" }, /workflow_ref/],
    ["workflow_ref control character", { workflowRef: "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/dev\nx" }, /workflow_ref/],
    ["run_id zero", { runId: "0" }, /run_id/],
    ["run_id leading zero", { runId: "01" }, /run_id/],
    ["run_id text", { runId: "x" }, /run_id/],
    ["run_attempt zero", { runAttempt: "0" }, /run_attempt/],
    ["run_attempt text", { runAttempt: "x" }, /run_attempt/],
    ["a tag ref", { ref: "refs/tags/v1.0.2-rc.1" }, /tag/],
    ["a pull-request ref", { ref: "refs/pull/1/merge" }, /named branch/],
    ["an empty ref", { ref: "" }, /ref/],
    ["an uppercase sha", { sha: "A".repeat(40) }, /40 lowercase hex/],
    ["a short sha", { sha: "a".repeat(39) }, /40 lowercase hex/],
    ["an unscoped name", { name: "@opum-ai" }, /scoped package name/],
    ["an uppercase name", { name: "@Opum-AI/core" }, /scoped package name/],
    ["rc.0", { version: "1.0.2-rc.0" }, /X\.Y\.Z-rc\.N/],
    ["rc.01", { version: "1.0.2-rc.01" }, /X\.Y\.Z-rc\.N/],
    ["a leading zero", { version: "1.0.02" }, /X\.Y\.Z/],
    ["a wrong filename", { version: "1.0.2-rc.2" }, /is not .* for/],
    ["a malformed integrity", { integrity: "sha512-short" }, /sha512-<base64>/],
    ["an empty integrity", { integrity: "" }, /integrity/],
    ["an empty attestation id", { attestationId: "" }, /attestation_id/],
    ["a malformed attestation id", { attestationId: "a b" }, /attestation_id/],
    ["a missing rc", { rc: "" }, /rc/],
    ["rc zero", { rc: "0" }, /rc/],
    ["rc leading zero", { rc: "01" }, /rc/],
    ["rc text", { rc: "x" }, /rc/],
  ];
  for (const [label, change, re] of bad) {
    expect(() => buildCandidateReceipt(goodInput(change)), label).toThrow(re);
  }
  // The gate admits any `refs/heads/*`, so git-legal punctuation such as `@` and `+` must survive
  // the receipt too (it used to refuse them after the pack had already run).
  for (const ref of ["refs/heads/foo@bar", "refs/heads/a+b", "refs/heads/release/1.0.2-rc.1"])
    expect(() => buildCandidateReceipt(goodInput({ ref })), ref).not.toThrow();
  // A missing file, and a well-formed digest of different bytes, each refuse. The absent path is
  // CORRECTLY NAMED, so it reaches readFileSync instead of failing the filename check first.
  expect(() => buildCandidateReceipt(goodInput({ tarball: join(tmp(), candidateFilename(NAME, VERSION)) }))).toThrow(/could not read/);
  expect(() => buildCandidateReceipt(goodInput({ integrity: SHA512 }))).toThrow(/not the integrity this run computed/);
});

test("the CLI writes the receipt, and refuses a digest mismatch without writing one", () => {
  const dir = tmp();
  const { file, integrity } = tarball();
  const out = join(dir, "candidate-receipt.json");
  const args = [
    "--repository", "opum-ai/opum-core",
    "--workflow-ref", "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/release/1.0.2-rc.1",
    "--run-id", "4242", "--run-attempt", "1",
    "--ref", "refs/heads/release/1.0.2-rc.1", "--sha", SHA,
    "--name", NAME, "--version", VERSION, "--tarball", file, "--attestation-id", "1234567", "--rc", "1",
  ];
  const run = (...extra: string[]) =>
    spawnSync(process.execPath, [join(root, "scripts/candidate-receipt.mjs"), ...args, ...extra], { encoding: "utf8" });
  const ok = run("--integrity", integrity, "--out", out);
  expect(ok.status).toBe(0);
  expect(JSON.parse(readFileSync(out, "utf8")).tarballs[0].integrity).toBe(integrity);
  // A mismatch refuses with exactly one escaped ::error:: line and writes nothing.
  const badOut = join(dir, "bad.json");
  const bad = run("--integrity", SHA512, "--out", badOut);
  expect(bad.status).toBe(1);
  const lines = bad.stderr.trim().split("\n");
  expect(lines.length).toBe(1);
  expect(lines[0]).toStartWith("::error::");
  expect(() => readFileSync(badOut, "utf8")).toThrow();
  // No --out (or an empty one) is usage (2); a missing required flag is a refusal (1).
  expect(run("--integrity", integrity).status).toBe(2);
  expect(run("--integrity", integrity, "--out", "").status).toBe(2);
  expect(spawnSync(process.execPath, [join(root, "scripts/candidate-receipt.mjs")], { encoding: "utf8" }).status).toBe(1);
});

// --- the workflow: the pack-only mode and the unreachable release path ------------------------------

const jobAt = (name: string) => release.indexOf(`\n  ${name}:\n`);
const inJob = (name: string, next: string, change: (job: string) => string) => {
  const at = jobAt(name);
  const stop = next === "" ? release.length : release.indexOf(`\n  ${next}:\n`);
  expect(at, name).toBeGreaterThan(-1);
  expect(stop, `${name} ends before ${next}`).toBeGreaterThan(at);
  return release.slice(0, at) + change(release.slice(at, stop)) + release.slice(stop);
};

test("the clean release workflow passes the scanner", () => {
  expect(workflowProblems(release)).toEqual([]);
});

test("the candidate job packs and attests, and holds no environment, secret or registry", () => {
  const doc = Bun.YAML.parse(release) as any;
  const job = doc.jobs.candidate;
  expect(job.if).toBe(CANDIDATE_IF);
  // OCORE-43: id-token and attestations, write, for the signed build attestation only.
  expect(job.permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" });
  expect(job.environment).toBeUndefined();
  expect(JSON.stringify(job)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|registry\.npmjs\.org|npm stage|npm publish/i);
});

test("every release-only job, and the which-run proof, is gated on exactly the release mode", () => {
  const doc = Bun.YAML.parse(release) as any;
  for (const name of ["package", "plan", "publish", "next-step"]) expect(doc.jobs[name].if, name).toBe(RELEASE_ONLY_IF);
  const prove = doc.jobs.gate.steps.find((step: any) => String(step.run ?? "").includes("prove-run.mjs"));
  expect(prove.if).toBe("steps.resolve.outputs.mode == 'release'");
});

test("each candidate rule goes red when its line is mutated", () => {
  const mutations: Array<[string, string, RegExp]> = [
    // the mode gate
    ["the candidate gate removed", inJob("candidate", "plan", (job) => job.replace(`    if: ${CANDIDATE_IF}\n`, "")), /candidate job keys|candidate mode/],
    ["the candidate gate widened to release", inJob("candidate", "plan", (job) => job.replace(`    if: ${CANDIDATE_IF}`, `    if: ${RELEASE_ONLY_IF}`)), /candidate job is not gated on exactly the candidate mode/],
    ["the publish gate removed", inJob("publish", "next-step", (job) => job.replace(`    if: ${RELEASE_ONLY_IF}\n`, "")), /not gated on exactly the release mode/],
    ["the plan gate removed", inJob("plan", "publish", (job) => job.replace(`    if: ${RELEASE_ONLY_IF}\n`, "")), /not gated on exactly the release mode/],
    ["the package gate widened to candidate", inJob("package", "candidate", (job) => job.replace(`    if: ${RELEASE_ONLY_IF}`, `    if: ${CANDIDATE_IF}`)), /not gated on exactly the release mode/],
    ["the next-step gate removed", inJob("next-step", "", (job) => job.replace(`    if: ${RELEASE_ONLY_IF}\n`, "")), /not gated on exactly the release mode/],
    ["the which-run proof ungated", release.replace("        if: steps.resolve.outputs.mode == 'release'\n", ""), /which-run proof is not gated/],
    // the candidate's job shape and credential posture
    ["a wider write on the candidate", inJob("candidate", "plan", (job) => job.replace("      attestations: write\n", "      attestations: write\n      packages: write\n")), /permissions|permission packages/],
    ["an extra read scope on the candidate", inJob("candidate", "plan", (job) => job.replace("      attestations: write\n", "      attestations: write\n      actions: read\n")), /permissions are not exactly contents: read/],
    ["id-token on the package job", inJob("package", "candidate", (job) => job.replace("      actions: read\n", "      actions: read\n      id-token: write\n")), /permission id-token|mentions id-token/],
    ["an environment on the candidate", inJob("candidate", "plan", (job) => job.replace("    timeout-minutes: 20\n", "    timeout-minutes: 20\n    environment: npm-release\n")), /environment|keys/],
    ["the candidate timeout lowered", inJob("candidate", "plan", (job) => job.replace("    timeout-minutes: 20\n", "    timeout-minutes: 1\n")), /timeout is not exactly 20/],
    ["the candidate not needing the gate", inJob("candidate", "plan", (job) => job.replace("    needs: gate\n", "    needs: []\n")), /candidate job does not need exactly the gate/],
    ["the gate mode output taken from the proof", release.replace("      mode: ${{ steps.resolve.outputs.mode }}", "      mode: ${{ steps.prove.outputs.mode }}"), /does not export mode from the resolver/],
    ["package not needing the gate", release.replace("    name: package (at the proven SHA)\n    needs: gate\n", "    name: package (at the proven SHA)\n    needs: []\n"), /package job does not need exactly the gate/],
    ["next-step not needing the gate", release.replace("    needs: [gate, publish]\n", "    needs: [publish]\n"), /next-step job does not need exactly gate and publish/],
    // no publisher of any flavour, and no secret
    ["an npm stage call in the candidate", inJob("candidate", "plan", (job) => job.replace("          npm pack --ignore-scripts", "          npm stage publish x.tgz\n          npm pack --ignore-scripts")), /stage or publish/],
    ["a bun publish in the candidate", inJob("candidate", "plan", (job) => job.replace("          bun test\n", "          bun publish\n          bun test\n")), /stage or publish/],
    ["a registry URL in the candidate", inJob("candidate", "plan", (job) => job.replace("          npm pack --ignore-scripts", "          npm publish x.tgz --registry=https://registry.npmjs.org/\n          npm pack --ignore-scripts")), /stage or publish|registry/],
    ["a secret in the candidate", inJob("candidate", "plan", (job) => job.replace("          REF: ${{ github.ref }}\n", "          REF: ${{ github.ref }}\n          T: ${{ secrets.NPM_STAGE_TOKEN }}\n")), /secret|token/],
    // exact step pins: a softened or replaced command must not pass on a substring
    ["a check softened with || true", inJob("candidate", "plan", (job) => job.replace('          node scripts/check-package.mjs --release "$VERSION"\n', '          node scripts/check-package.mjs --release "$VERSION" || true\n')), /byte for byte/],
    ["smoke softened with || true", inJob("candidate", "plan", (job) => job.replace("          node scripts/smoke-packed.mjs\n", "          node scripts/smoke-packed.mjs || true\n")), /byte for byte/],
    ["the prepare run replaced by an echo", inJob("candidate", "plan", (job) => job.replace('run: node scripts/prepare-release-manifest.mjs "$VERSION"', 'run: echo prepare-release-manifest.mjs "$VERSION"')), /byte for byte/],
    ["the second HEAD proof line removed", inJob("candidate", "plan", (job) => job.replace('          test "$PROVEN" = "$GITHUB_SHA"\n', "")), /byte for byte/],
    ["the re-prove step removed", inJob("candidate", "plan", (job) => job.replace(/      - name: Re-prove[\s\S]*?\n      - name: Upload the candidate tarballs/, "\n      - name: Upload the candidate tarballs")), /live steps|byte for byte/],
    ["the run summary softened to an echo", inJob("candidate", "plan", (job) => job.replace('          cat candidate-receipt/candidate-receipt.json >> "$GITHUB_STEP_SUMMARY"\n', '          echo "wrote candidate-receipt/candidate-receipt.json" >> "$GITHUB_STEP_SUMMARY"\n')), /byte for byte/],
    ["the resolver's mode write removed", release.replace('          echo "mode=$MODE" >> "$GITHUB_OUTPUT"\n', ""), /byte for byte/],
    ["the resolver's sha check removed", release.replace('          if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then\n', ""), /byte for byte/],
    // uses/with pins
    ["the candidate checkout moved off the proven SHA", inJob("candidate", "plan", (job) => job.replace("          ref: ${{ needs.gate.outputs.proven_sha }}\n", "          ref: ${{ github.sha }}\n")), /with: is not exactly/],
    ["the tarballs artifact renamed", inJob("candidate", "plan", (job) => job.replace("          name: candidate-tarballs\n", "          name: opum-core-release-tarball\n")), /with: is not exactly/],
    ["the receipt artifact removed", inJob("candidate", "plan", (job) => job.replace(/      - name: Upload the candidate receipt\n        uses: actions\/upload-artifact@[0-9a-f]+ # v4\.6\.2\n        with:\n          name: candidate-receipt\n          path: candidate-receipt\/\n          if-no-files-found: error\n          retention-days: 45\n/, "")), /live steps|expected exactly 2/],
    ["the tarball retention lowered to 7 days", inJob("candidate", "plan", (job) => job.replace("          name: candidate-tarballs\n          path: candidate-out/\n          if-no-files-found: error\n          retention-days: 45\n", "          name: candidate-tarballs\n          path: candidate-out/\n          if-no-files-found: error\n          retention-days: 7\n")), /with: is not exactly/],
    ["the tarballs artifact path widened", inJob("candidate", "plan", (job) => job.replace("          name: candidate-tarballs\n          path: candidate-out/\n", "          name: candidate-tarballs\n          path: ./\n")), /with: is not exactly/],
    ["the missing-file refusal removed", inJob("candidate", "plan", (job) => job.replace("          if-no-files-found: error\n", "          if-no-files-found: warn\n")), /with: is not exactly/],
    ["a step-level if on the candidate", inJob("candidate", "plan", (job) => job.replace("      - name: Install, typecheck, test and build on the committed manifest\n", "      - name: Install, typecheck, test and build on the committed manifest\n        if: true\n")), /keys|if:/],
    ["a step before the candidate checkout", inJob("candidate", "plan", (job) => job.replace("      - uses: actions/checkout@", "      - name: Extra\n        shell: bash\n        run: true\n      - uses: actions/checkout@")), /live steps|keys|step 1/],
  ];
  for (const [label, mutated, re] of mutations) {
    expect(mutated, `${label} did not change the file`).not.toBe(release);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(re);
  }
});

test("the gate resolver admits a candidate only from a named branch, at 1.0.2 or a 1.0.2-rc.N plumbing version", () => {
  const doc = Bun.YAML.parse(release) as any;
  const run = String(doc.jobs.gate.steps[0].run ?? "");
  for (const needle of ["refs/tags/*", "refs/heads/*", "refs/heads/main", "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$"]) expect(run, needle).toContain(needle);
});
