import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCandidateReceipt, sha512Integrity, workflowPathFromRef } from "../scripts/candidate-receipt.mjs";
import { RESOLVE_RUN, workflowProblems } from "./release-workflow-scan";
import { candidateTarball } from "./tar-fixtures";

/**
 * OCORE-42: two findings from the OCORE-40 review.
 *
 * N1 — the gate resolver was presence-pinned, so deleting an `exit 1`, swapping the
 * `release)`/`candidate)` labels or appending a second `echo mode=...` stayed green.
 * Its whole run text is now one constant, and every one of those holes is mutated red.
 *
 * N5 (ruled) — the receipt's `workflow` key is the workflow FILE PATH, derived from
 * GITHUB_WORKFLOW_REF, never the display name (another file can carry the same
 * `name:`), and it refuses anything outside `^\.github/workflows/[^/]+\.ya?ml$`.
 */

const root = join(__dirname, "..");
const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const doc = Bun.YAML.parse(release) as any;
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore42-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// --- N1: the resolver is pinned byte for byte -------------------------------------------------------

test("the clean workflow scans clean and the resolver is pinned to the shipped text exactly", () => {
  expect(workflowProblems(release)).toEqual([]);
  const resolve = doc.jobs.gate.steps[0];
  expect(resolve.id).toBe("resolve");
  expect(resolve.run).toBe(RESOLVE_RUN);
  // The pins in the constant are the rules themselves: the contract the mutants below remove.
  for (const needle of ['"refs/heads/main"', "refs/tags/*", "refs/heads/*", "^(0|[1-9][0-9]*)\\.", '"$SHA" =~ ^[0-9a-f]{40}$', 'echo "mode=$MODE"', 'echo "proven_sha=$SHA"'])
    expect(RESOLVE_RUN).toContain(needle);
});

/** Swap the two case labels only: `release)` becomes `candidate)` and vice versa. */
function swapLabels(text: string): string {
  return text
    .replace("            release)\n", "            __SWAP__)\n")
    .replace("            candidate)\n", "            release)\n")
    .replace("            __SWAP__)\n", "            candidate)\n");
}

const EXIT_MAIN = '                echo "::error::release.yml must be dispatched from main, not $(safe "$REF")"\n                exit 1\n';
const EXIT_TAG = '                echo "::error::a candidate must be dispatched from a named branch ref, never a tag: $(safe "$REF")"\n                exit 1\n';
const EXIT_RELEASE_VERSION = '                echo "::error::version $(safe "$VERSION") is not X.Y.Z or X.Y.Z-rc.N"\n                exit 1\n';
const EXIT_CANDIDATE_VERSION = '                echo "::error::a candidate version $(safe "$VERSION") is not X.Y.Z (the qualifying release version) or X.Y.Z-rc.N (for trying out)"\n                exit 1\n';
const APPEND_MODE = '          echo "proven_sha=$SHA" >> "$GITHUB_OUTPUT"\n';

test("every resolver hole the presence check missed is now a red mutant", () => {
  const mutations: Array<[string, string]> = [
    ["the exit after the main-ref check deleted", release.replace(EXIT_MAIN, EXIT_MAIN.replace("                exit 1\n", ""))],
    ["the exit after the tag check deleted", release.replace(EXIT_TAG, EXIT_TAG.replace("                exit 1\n", ""))],
    ["the exit after the release version check deleted", release.replace(EXIT_RELEASE_VERSION, EXIT_RELEASE_VERSION.replace("                exit 1\n", ""))],
    ["the exit after the candidate version check deleted", release.replace(EXIT_CANDIDATE_VERSION, EXIT_CANDIDATE_VERSION.replace("                exit 1\n", ""))],
    ["the release) and candidate) labels swapped", swapLabels(release)],
    ['an echo "mode=release" appended', release.replace(APPEND_MODE, `${APPEND_MODE}          echo "mode=release"\n`)],
  ];
  for (const [label, mutated] of mutations) {
    expect(mutated, `${label} did not change the file`).not.toBe(release);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(/resolver is not byte for byte/);
  }
  // The checked-in constants never silently drift from the shipped text either.
  expect(RESOLVE_RUN).toBe(doc.jobs.gate.steps[0].run);
});

test("the resolver pin is not vacuous: the step's id, key set and env are pinned too", () => {
  expect(workflowProblems(release.replace("        id: resolve\n", "        id: resolve-mode\n")).join("\n")).toMatch(/main refusal is not the first gate step/);
  expect(workflowProblems(release.replace("          MODE: ${{ inputs.mode }}\n", "          MODE: ${{ inputs.tag }}\n")).join("\n")).toMatch(/resolve step env/);
  expect(workflowProblems(release.replace("          SHA: ${{ github.sha }}\n", "          SHA: ${{ github.sha }}\n          EXTRA: x\n")).join("\n")).toMatch(/resolve step (keys|env)/);
});

// --- N4: the dead proof outputs are gone ------------------------------------------------------------

test("the gate exports only what the resolver proves; the proof step no longer writes dead outputs", () => {
  expect(doc.jobs.gate.outputs).toEqual({
    proven_sha: "${{ steps.resolve.outputs.proven_sha }}",
    mode: "${{ steps.resolve.outputs.mode }}",
  });
  const prove = doc.jobs.gate.steps.find((step: any) => String(step.run ?? "").includes("prove-run.mjs"));
  expect(prove).toBeDefined();
  expect(String(prove.run)).not.toContain('>> "$GITHUB_OUTPUT"');
  expect(prove.id).toBeUndefined();
});

// --- N5: the receipt's workflow is the file path, derived from GITHUB_WORKFLOW_REF -------------------

const REPO = "opum-ai/opum-core";
const REAL_REF = "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/dev";

test("the workflow path is derived from the full real-shaped reference", () => {
  expect(workflowPathFromRef(REPO, REAL_REF)).toBe(".github/workflows/release.yml");
  expect(workflowPathFromRef(REPO, "opum-ai/opum-core/.github/workflows/release.yml@refs/pull/7/merge")).toBe(".github/workflows/release.yml");
  // A .yaml file is admitted by the ruled pattern, beside the .yml one.
  expect(workflowPathFromRef(REPO, "opum-ai/opum-core/.github/workflows/release.yaml@refs/heads/main")).toBe(".github/workflows/release.yaml");
});

test("a display name, another repository, a nested path or a missing ref suffix all refuse", () => {
  const bad: Array<[string, unknown, RegExp]> = [
    ["the display name", "Release", /workflow_ref/],
    ["a bare path", ".github/workflows/release.yml", /does not start with/],
    ["another repository", "opum-ai/opum-tasks/.github/workflows/release.yml@refs/heads/dev", /does not start with/],
    ["an unqualified prefix", "opum-core/.github/workflows/release.yml@refs/heads/dev", /does not start with/],
    ["no @refs suffix", "opum-ai/opum-core/.github/workflows/release.yml", /no @refs/],
    ["a non-refs suffix", "opum-ai/opum-core/.github/workflows/release.yml@main", /no @refs/],
    ["a nested path", "opum-ai/opum-core/.github/workflows/sub/release.yml@refs/heads/dev", /does not name one file/],
    ["a path outside .github/workflows", "opum-ai/opum-core/release.yml@refs/heads/dev", /does not name one file/],
    ["an extensionless file", "opum-ai/opum-core/.github/workflows/release@refs/heads/dev", /does not name one file/],
    ["a whitespace ref", "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/de v", /malformed @refs/],
    ["an empty value", "", /workflow_ref/],
    ["a non-string", 7, /workflow_ref/],
  ];
  for (const [label, ref, re] of bad) expect(() => workflowPathFromRef(REPO, ref), label).toThrow(re);
  expect(() => workflowPathFromRef("not-a-repo", REAL_REF)).toThrow(/owner\/name/);
});

test("the receipt carries the file path, and the candidate step reads github.workflow_ref", () => {
  const dir = tmp();
  const file = join(dir, "opum-ai-core-1.0.2-rc.1.tgz");
  writeFileSync(file, candidateTarball({ name: "@opum-ai/core", version: "1.0.2-rc.1" }));
  const receipt = buildCandidateReceipt({
    repository: REPO,
    workflowRef: REAL_REF,
    runId: "4242",
    runAttempt: "1",
    ref: "refs/heads/dev",
    sha: "a".repeat(40),
    name: "@opum-ai/core",
    version: "1.0.2-rc.1",
    tarball: file,
    integrity: sha512Integrity(readFileSync(file)),
    attestationId: "12345",
    rc: "1",
  });
  expect(receipt.workflow).toBe(".github/workflows/release.yml");
  // "Release" is the display name: it is refused, never recorded.
  expect(() =>
    buildCandidateReceipt({
      repository: REPO,
      workflowRef: "Release",
      runId: "4242",
      runAttempt: "1",
      ref: "refs/heads/dev",
      sha: "a".repeat(40),
      name: "@opum-ai/core",
      version: "1.0.2-rc.1",
      tarball: file,
      integrity: sha512Integrity(readFileSync(file)),
      attestationId: "12345",
      rc: "1",
    }),
  ).toThrow(/workflow_ref/);

  const receiptStep = doc.jobs.candidate.steps.find((step: any) => String(step.run ?? "").includes("candidate-receipt.mjs"));
  expect(receiptStep.env.WORKFLOW_REF).toBe("${{ github.workflow_ref }}");
  expect(receiptStep.env.WORKFLOW).toBeUndefined();
  expect(String(receiptStep.run)).toContain('--workflow-ref "$WORKFLOW_REF"');
  expect(String(receiptStep.run)).not.toContain("--workflow ");
});
