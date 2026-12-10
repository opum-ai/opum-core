#!/usr/bin/env node
// OCORE-17, DEC-331 (a4)(i): the which-run proof. A run whose head_sha is the
// commit being released did not necessarily BUILD that commit: ci.yml also runs
// on pull_request, and a pull_request run builds refs/pull/N/merge while
// reporting the PR head as head_sha. So a run proves the commit only when its
// workflow path is the expected one, its event is one the caller allows (ci.yml allows push only: it has no
// workflow_dispatch trigger),
// its head repository is this repository, its head_sha is the commit, and its
// conclusion is success. A missing or unreadable field refuses: an unprovable
// run is not a proven run. The SHA this proof establishes is the PROVEN SHA that
// every credential job checks out and that G3 (OCORE-19) binds the attestation
// to. Modelled on opum-ai/opum-tasks scripts/qualification/prove-run.mjs.
// Exit codes: 0 proven, 1 refuse, 2 usage.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const str = (value) => (typeof value === "string" ? value : "");

/** Every reason this run does not prove the commit; empty means it does. */
export function runProofProblems(run, { path, events, headRepository, headSha } = {}) {
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return ["the run record is not an object; an unreadable run is not a proven run"];
  const label = run.id === undefined ? "the run" : `run ${run.id}`;
  const problems = [];
  const check = (name, actual, expected, ok = actual === expected) => {
    if (!expected) problems.push(`no ${name} was given to prove against`);
    else if (!actual) problems.push(`${label} records no ${name}; refusing`);
    else if (!ok) problems.push(`${label} has ${name} '${actual}', not '${expected}'; refusing`);
  };
  check("workflow path", str(run.path), path);
  check("head repository", str(run.head_repository?.full_name), headRepository);
  check("head sha", str(run.head_sha), headSha);
  const event = str(run.event);
  if (!Array.isArray(events) || events.length === 0)
    problems.push("no allowed event was given to prove against");
  else if (!event) problems.push(`${label} records no event; refusing`);
  else if (!events.includes(event))
    problems.push(
      `${label} was triggered by '${event}', not ${events.join(" or ")}; a pull_request run builds refs/pull/N/merge, so it cannot prove the commit; refusing`,
    );
  if (str(run.conclusion) !== "success")
    problems.push(`${label} concluded '${str(run.conclusion)}', not 'success'; refusing`);
  return problems;
}

/** Newest qualifying run (created_at, then id), or null with every rejection. */
export function selectRun(runs, expectations) {
  if (!Array.isArray(runs)) return { chosen: null, rejected: [], problems: ["the run list is not an array"] };
  const qualifying = [];
  const rejected = [];
  for (const run of runs) {
    const problems = runProofProblems(run, expectations);
    if (problems.length === 0) qualifying.push(run);
    else rejected.push(problems.join("; "));
  }
  qualifying.sort(
    (a, b) =>
      str(b.created_at).localeCompare(str(a.created_at)) || Number(b.id) - Number(a.id),
  );
  return { chosen: qualifying[0] ?? null, rejected, problems: [] };
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const events = argv.flatMap((arg, i) => (arg === "--event" ? [argv[i + 1]] : []));
  const [file, path, headRepository, headSha] = ["runs-json", "path", "head-repository", "head-sha"].map(flag);
  if (!file || !path || !headRepository || !headSha || events.length === 0) {
    console.error("usage: prove-run.mjs --runs-json <file> --path <wf> --event <e>... --head-repository <o/r> --head-sha <sha>");
    return 2;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`::error::could not read the run list (${error.message}); refusing`);
    return 1;
  }
  const result = selectRun(Array.isArray(parsed) ? parsed : [parsed], { path, events, headRepository, headSha });
  if (result.problems.length > 0 || result.chosen === null) {
    for (const line of [...result.problems, ...result.rejected]) console.error(`rejected: ${line}`);
    console.error(`::error::no run of ${path} in ${headRepository} proves ${headSha}; refusing`);
    return 1;
  }
  console.log(`run_id=${result.chosen.id}`);
  console.log(`proven_sha=${result.chosen.head_sha}`);
  return 0;
}

// realpath on both sides: through a symlinked path the plain comparison is false and the
// script would exit 0 having decided nothing, which for a gate is a silent pass.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]))
  process.exitCode = main(process.argv.slice(2));
