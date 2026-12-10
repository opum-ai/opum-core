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
const SHA1 = /^[0-9a-f]{40}$/;
const str = (value) => (typeof value === "string" ? value : "");

/** Every reason this run record is not the staging run; empty means it is. */
export function stagingRunProblems(run, { runId, repository } = {}) {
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
  return problems;
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--run-json", "--run-id", "--repo"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || argv.length !== 6 || !flag("run-json") || !flag("run-id") || !flag("repo")) {
    console.error("usage: prove-staging-run.mjs --run-json <file> --run-id <digits> --repo <owner/name>");
    return 2;
  }
  let run;
  try {
    run = JSON.parse(readFileSync(flag("run-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the run record is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  const problems = stagingRunProblems(run, { runId: flag("run-id"), repository: flag("repo") });
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${escapeCommand(problem)}`);
    return 1;
  }
  console.log(`run_id=${run.id}`);
  console.log(`proven_sha=${run.head_sha}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
