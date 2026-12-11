import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ARMED, INPUTS_RUN, REFUSAL_RUN, workflowProblems, workflowProblemsWithRoute } from "./release-workflow-scan";

/**
 * OCORE-24 PR 2 / acceptance criterion 8: step 0 is removed only in the same change that adds this
 * route-complete test and flips ARMED. The test proves the five route legs the criterion names — G3,
 * finalize, preflight, plan and the guards — are each present AND each red when broken, through the
 * route entry point (which reads release-verify.yml from disk and composes every leg). Two legs are
 * proven by removing the step (G3, the preflight); the other three by softening the line that does
 * the work (finalize's tag-at-PROVEN, the plan's PROVEN == GITHUB_SHA proof, a guard line). A bare
 * green scan would not be enough: a softened leg would leave it green and a release could ship
 * missing a post-approval step.
 */
const root = join(__dirname, "..");
const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const verify = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const route = (r = release, v = verify) => workflowProblemsWithRoute(r, v);

/** Cut `source` from the start marker through the end marker (the end marker is kept). */
const cut = (source: string, start: string, end: string): string => {
  const at = source.indexOf(start);
  const stop = source.indexOf(end, at + 1);
  expect(at, `start marker ${JSON.stringify(start)} is present`).toBeGreaterThan(-1);
  expect(stop, `end marker ${JSON.stringify(end)} follows`).toBeGreaterThan(at);
  return source.slice(0, at) + source.slice(stop);
};

test("route complete: step 0 is gone, ARMED is false, and every leg is present through the entry point", () => {
  expect(ARMED).toBe(false);
  expect(workflowProblems(release)).toEqual([]);
  expect(route()).toEqual([]);
  const steps = (Bun.YAML.parse(release) as any).jobs.publish.steps;
  expect(steps.length).toBe(10);
  expect(steps[0].run).toBe(INPUTS_RUN);
  expect(steps.some((s: { run?: string }) => s.run === REFUSAL_RUN)).toBe(false);
});

test("G3: removing the attestation-binding step is red through the route", () => {
  const mutated = cut(verify, "      - name: G3 - bind the served attestation", "\n  finalize:");
  expect(mutated).not.toBe(verify);
  expect(route(release, mutated).join("\n")).toMatch(/G3|expected exactly 5/);
});

test("finalize: softening the tag step is red through the route", () => {
  const mutated = verify.replace('git tag "v$VERSION" "$PROVEN"', "git tag v$VERSION");
  expect(mutated).not.toBe(verify);
  expect(route(release, mutated).join("\n")).toMatch(/finalize tag step/);
});

test("preflight: removing the environment-policy preflight is red through the route", () => {
  const mutated = cut(release, "      - name: Preflight -- npm-release", "\n\n  # DEC-331 (a7), option B (OCORE-24)");
  expect(mutated).not.toBe(release);
  expect(route(mutated).join("\n")).toMatch(/plan job has 6 live steps|plan step 7/);
});

test("plan: softening the PROVEN == GITHUB_SHA proof is red through the route", () => {
  // The candidate job carries the same two-line HEAD/PROVEN proof, so target the plan job's copy.
  const planAt = release.indexOf("\n  plan:\n");
  const publishAt = release.indexOf("\n  publish:\n");
  const planJob = release.slice(planAt, publishAt);
  const mutated = release.slice(0, planAt) + planJob.replace('test "$PROVEN" = "$GITHUB_SHA"', 'test "$PROVEN" = "$PROVEN"') + release.slice(publishAt);
  expect(mutated).not.toBe(release);
  expect(route(mutated).join("\n")).toMatch(/plan step 2 run text/);
});

test("guards: softening a guard line in a credential step is red through the route", () => {
  const mutated = release.replace("test ! -e .npmrc", "true # test ! -e .npmrc");
  expect(mutated).not.toBe(release);
  expect(route(mutated).join("\n")).toMatch(/byte for byte|secretless guard/);
});
