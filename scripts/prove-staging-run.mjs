#!/usr/bin/env node
// OCORE-19: which run staged the release this verify run is about to read. A run id is an input
// and an input is not an identity (opum-ai/opum-core is public: a fork or a branch run of a
// modified release.yml also sits in a run list). So the run record is READ from the API by the
// workflow and judged here: it must be run <id>, of THIS repository's release.yml, on main, from
// a workflow_dispatch, finished and successful. The PROVEN SHA is the run's own head_sha, read
// from the record, never from an input: release.yml's gate proved CI ran at exactly that commit
// and every credential job checked out exactly that commit, so it is the SHA G3 binds the
// attestation to (opum-ai/opum-doc#2321). Exit codes: 0 proven, 1 refuse, 2 usage.
import { readFileSync } from "node:fs";

import { isMain } from "./is-main.mjs";
import { escapeCommand } from "./release-plan.mjs";
import { runProofProblems } from "./prove-run.mjs";

export const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
/**
 * OCORE-45: the publish job's display name in release.yml, the only job that stages a release.
 * A run whose publish job is absent (a candidate dispatch) or did not succeed has not staged
 * anything, whatever its run-level conclusion says. The release scanner pins this name against
 * the workflow's own `publish:` job name, so a rename is a red scan rather than a silent pass.
 */
export const PUBLISH_JOB_NAME = "publish (npm stage, DEC-331 a7 - no checkout, no repository code)";
const SHA1 = /^[0-9a-f]{40}$/;
const str = (value) => (typeof value === "string" ? value : "");

/**
 * The jobs list, read from `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs`. A run-level
 * conclusion of success does not say every job ran: a candidate run's publish job is skipped and
 * the run is still green, so the staging proof must read the jobs, not infer them.
 */
export function publishJobProblems(jobs) {
  if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs))
    return ["the jobs list is not an object; a run whose jobs were not read is not a proven staging run"];
  const problems = [];
  if (!Number.isSafeInteger(jobs.total_count) || jobs.total_count < 1) problems.push(`the jobs list's total_count ${JSON.stringify(jobs.total_count)} is not a positive integer`);
  const list = jobs.jobs;
  if (!Array.isArray(list)) return [...problems, "the jobs list carries no jobs array"];
  if (!problems.length && list.length !== jobs.total_count)
    problems.push(`the jobs payload holds ${list.length} jobs but total_count is ${jobs.total_count}; a paginated list cannot prove the publish job ran`);
  const named = list.filter((job) => job !== null && typeof job === "object" && job.name === PUBLISH_JOB_NAME);
  if (named.length !== 1) problems.push(`the run has ${named.length} publish jobs named '${PUBLISH_JOB_NAME}', expected exactly one`);
  else if (named[0].conclusion !== "success")
    problems.push(
      str(named[0].conclusion) === ""
        ? "the run's publish job has no conclusion; a run that did not stage is not a staging run"
        : `the run's publish job concluded '${str(named[0].conclusion)}', not success; a run that did not stage is not a staging run`,
    );
  return problems;
}

/** Every reason this run record is not the staging run; empty means it is. */
export function stagingRunProblems(run, { runId, repository, jobs } = {}) {
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return ["the run record is not an object; an unreadable run is not a proven run"];
  const problems = [];
  if (!/^[1-9][0-9]{0,17}$/.test(str(runId))) problems.push(`the run id ${JSON.stringify(runId)} is not a plain positive integer`);
  else if (String(run.id) !== runId) problems.push(`the record is run ${JSON.stringify(run.id)}, not the requested ${runId}`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(str(repository))) problems.push(`the repository ${JSON.stringify(repository)} is not owner/name`);
  if (!SHA1.test(str(run.head_sha))) problems.push("the run records no 40-hex lowercase head_sha");
  if (problems.length) return problems;
  // The path form differs by trigger: with or without the "@<ref>" suffix. Either is release.yml
  // on main; any other file, or another ref, is not.
  const path = str(run.path) === `${RELEASE_WORKFLOW_PATH}@refs/heads/main` ? RELEASE_WORKFLOW_PATH : str(run.path);
  problems.push(
    ...runProofProblems({ ...run, path }, { path: RELEASE_WORKFLOW_PATH, events: ["workflow_dispatch"], headRepository: repository, headSha: run.head_sha }),
  );
  if (str(run.repository?.full_name) !== repository) problems.push(`run ${runId} belongs to '${str(run.repository?.full_name)}', not '${repository}'; refusing`);
  if (str(run.head_branch) !== "main") problems.push(`run ${runId} ran on '${str(run.head_branch)}', not main; refusing`);
  if (str(run.status) !== "completed") problems.push(`run ${runId} is '${str(run.status)}', not completed; refusing`);
  // A run that is green but never ran its publish job staged nothing (OCORE-45).
  problems.push(...publishJobProblems(jobs));
  return problems;
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--run-json", "--jobs-json", "--run-id", "--repo"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || argv.length !== 8 || !flag("run-json") || !flag("jobs-json") || !flag("run-id") || !flag("repo")) {
    console.error("usage: prove-staging-run.mjs --run-json <file> --jobs-json <file> --run-id <digits> --repo <owner/name>");
    return 2;
  }
  let run;
  try {
    run = JSON.parse(readFileSync(flag("run-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the run record is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  let jobs;
  try {
    jobs = JSON.parse(readFileSync(flag("jobs-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the jobs list is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  const problems = stagingRunProblems(run, { runId: flag("run-id"), repository: flag("repo"), jobs });
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${escapeCommand(problem)}`);
    return 1;
  }
  console.log(`run_id=${run.id}`);
  console.log(`proven_sha=${run.head_sha}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
