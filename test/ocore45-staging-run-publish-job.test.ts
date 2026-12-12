import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { PUBLISH_JOB_NAME, publishJobProblems, stagingRunProblems } from "../scripts/prove-staging-run.mjs";
import { workflowProblems } from "./release-workflow-scan";

/**
 * OCORE-45 (N2 of the OCORE-40 review): a candidate dispatch from main is a green
 * workflow_dispatch of release.yml on main, so the run record alone accepted it even though its
 * publish job was skipped and it staged nothing. The staging proof now reads the run's jobs and
 * refuses unless exactly one job named PUBLISH_JOB_NAME concluded success. A clean staging run
 * is the positive control in every case below.
 */

const root = join(__dirname, "..");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore45-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const SHA = "a".repeat(40);
const run = () => ({
  id: 4242,
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: SHA,
  status: "completed",
  conclusion: "success",
  repository: { full_name: "opum-ai/opum-core" },
  head_repository: { full_name: "opum-ai/opum-core" },
});
const publish = (conclusion: unknown = "success") => ({ name: PUBLISH_JOB_NAME, conclusion });
const gate = { name: "gate (which-run proof)", conclusion: "success" };
const candidateJob = { name: "candidate (pack only)", conclusion: "success" };
const jobs = (...list: unknown[]) => ({ total_count: list.length, jobs: list });
const expectations = (jobList: unknown) => ({ runId: "4242", repository: "opum-ai/opum-core", jobs: jobList });

test("a run whose publish job succeeded is the clean case, and the same run without it is refused", () => {
  expect(stagingRunProblems(run(), expectations(jobs(gate, publish())))).toEqual([]);
  // The candidate dispatch from main: every job green, publish skipped — it staged nothing.
  expect(stagingRunProblems(run(), expectations(jobs(gate, candidateJob, { name: "publish (npm stage, DEC-331 a7 - no checkout, no repository code)", conclusion: "skipped" }))).join("\n")).toMatch(
    /publish job concluded 'skipped'/,
  );
  // A candidate run as GitHub reports it: the release-only jobs are all present and skipped.
  expect(stagingRunProblems(run(), expectations(jobs(gate, candidateJob, { name: PUBLISH_JOB_NAME, conclusion: "skipped" }, { name: "plan (inputs, registry plan, environment preflight; no secret)", conclusion: "skipped" }))).length).toBeGreaterThan(0);
});

test("every way the publish job can be absent or unsuccessful refuses, beside the clean case", () => {
  expect(stagingRunProblems(run(), expectations(jobs(gate, publish())))).toEqual([]);
  const reds: Array<[string, unknown, RegExp]> = [
    ["publish skipped", jobs(gate, publish("skipped")), /concluded 'skipped'/],
    ["publish failed", jobs(gate, publish("failure")), /concluded 'failure'/],
    ["publish cancelled", jobs(gate, publish("cancelled")), /concluded 'cancelled'/],
    ["publish still running", jobs(gate, publish(null)), /no conclusion/],
    ["no publish job at all", jobs(gate, candidateJob), /0 publish jobs/],
    ["two publish jobs", jobs(gate, publish(), publish()), /2 publish jobs/],
    ["a renamed publish job", jobs(gate, { name: "publish", conclusion: "success" }), /0 publish jobs/],
    ["a truncated jobs list", { total_count: 3, jobs: [gate, publish()] }, /paginated list cannot prove/],
    ["no jobs at all", jobs(), /0 publish jobs/],
  ];
  for (const [label, jobList, re] of reds) expect(stagingRunProblems(run(), expectations(jobList)).join("\n"), label).toMatch(re);
  for (const unreadable of [undefined, null, "x", [], 7, { total_count: 2 }, { total_count: 0, jobs: [] }, { total_count: "2", jobs: [gate, publish()] }])
    expect(stagingRunProblems(run(), expectations(unreadable)).length, JSON.stringify(unreadable)).toBeGreaterThan(0);
  // The run-level refusals still come first: a failed run is refused even with a clean jobs list.
  expect(stagingRunProblems({ ...run(), conclusion: "failure" }, expectations(jobs(gate, publish()))).join("\n")).toMatch(/concluded 'failure'/);
  // publishJobProblems is its own exported gate, so the rule can be tested directly.
  expect(publishJobProblems(jobs(gate, publish()))).toEqual([]);
  expect(publishJobProblems(null).length).toBe(1);
});

test("the CLI refuses a green candidate run and proves a clean staging run", () => {
  const dir = tmp();
  const file = (name: string, body: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(body));
    return path;
  };
  const cli = (runFile: string, jobsFile: string) =>
    spawnSync("node", [join(root, "scripts/prove-staging-run.mjs"), "--run-json", runFile, "--jobs-json", jobsFile, "--run-id", "4242", "--repo", "opum-ai/opum-core"], { encoding: "utf8" });
  const ok = cli(file("run.json", run()), file("jobs.json", jobs(gate, publish())));
  expect(ok.status).toBe(0);
  expect(ok.stdout).toBe(`run_id=4242\nproven_sha=${SHA}\n`);
  const candidate = cli(file("run-c.json", run()), file("jobs-c.json", jobs(gate, candidateJob)));
  expect(candidate.status).toBe(1);
  expect(candidate.stdout).toBe("");
  expect(candidate.stderr.trim().split("\n").every((line) => line.startsWith("::error::"))).toBe(true);
});

test("the workflow's publish job carries the name the proof pins, and the proof reads the jobs", () => {
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  const publishJob = (Bun.YAML.parse(release) as any).jobs.publish;
  expect(publishJob.name).toBe(PUBLISH_JOB_NAME);
  // The rename check is not vacuous: a renamed publish job is a red scan (N2 of the #58 review).
  const renamed = release.replace(`    name: ${PUBLISH_JOB_NAME}\n`, "    name: publish\n");
  expect(renamed).not.toBe(release);
  expect(workflowProblems(renamed).join("\n")).toMatch(/publish job's name is/);
  const verify = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
  const proof = (Bun.YAML.parse(verify) as any).jobs.verify.steps.find((step: any) => String(step.run ?? "").includes("prove-staging-run.mjs"));
  expect(String(proof.run)).toContain('gh api "repos/$REPO/actions/runs/$RUN_ID/jobs?per_page=100" > jobs.json');
  expect(String(proof.run)).toContain("--jobs-json jobs.json");
  // The token reaches gh and nothing else: the proof itself still runs under env -u GH_TOKEN.
  expect(String(proof.run)).toContain("env -u GH_TOKEN node scripts/prove-staging-run.mjs");
});
