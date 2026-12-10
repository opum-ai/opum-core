import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * OCORE-15: the caret-range consumer proof must run in CI on the Node version
 * the package declares, or the guarantee regresses silently. This pins the job,
 * its Node pin and the script it runs. The job is not a required check yet; the
 * ruleset change that adds it is owed.
 */
const root = join(__dirname, "..");
const ci = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
  jobs: Record<string, { name?: string; "runs-on"?: string; steps: Array<Record<string, unknown>> }>;
};

type Step = Record<string, unknown>;

const job = ci.jobs["caret-consumer"];
const steps: Step[] = job?.steps ?? [];
const runs = steps.map((step) => String(step.run ?? ""));

test("ci.yml declares the caret-consumer job under its required-context name", () => {
  expect(job, "a caret-consumer job").toBeDefined();
  expect(job?.name).toBe("caret-range consumer import");
  expect(job?.["runs-on"]).toBe("ubuntu-latest");
});

test("the job runs on the Node floor engines.node declares", () => {
  const setup = steps.find((step) => String(step.uses ?? "").startsWith("actions/setup-node@"));
  expect(setup, "a setup-node step").toBeDefined();
  expect((setup?.with as Record<string, unknown> | undefined)?.["node-version"]).toBe(22);
});

test("the job builds, then runs the proof", () => {
  const buildAt = runs.findIndex((run) => run.includes("bun run build"));
  const proofAt = runs.findIndex((run) => run.includes("node scripts/verify-caret-consumer.mjs"));
  expect(buildAt).toBeGreaterThanOrEqual(0);
  expect(proofAt).toBeGreaterThan(buildAt);
});

test("every action in the job is pinned to a full commit SHA", () => {
  for (const step of steps) {
    if (step.uses === undefined) continue;
    expect(String(step.uses), String(step.uses)).toMatch(/@[0-9a-f]{40}$/);
  }
});

test("the proof script exists where the job runs it", () => {
  expect(existsSync(join(root, "scripts/verify-caret-consumer.mjs"))).toBe(true);
});
