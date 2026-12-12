#!/usr/bin/env node
// OCORE-43 (DEC-317 (a13), the stage-from-candidate path): stage the STORED candidate bytes
// instead of re-packing them. A candidate run uploads `candidate-tarballs` (the packed tarball)
// and `candidate-receipt` (candidate-receipt.json, whose sha512 was recomputed from the bytes it
// uploaded, and whose tarball entry names the signed build attestation the run created).
//
// This script is the release side of that contract. It re-reads the receipt, binds every field
// that identifies the run and the bytes, RECOMPUTES the sha512 of the stored tarball, requires the
// candidate's commit to be reachable from main (or to BE main's head), and only then copies the
// stored bytes into the release output directory. Nothing downstream can stage bytes this script
// did not hash, and no rc receipt can be staged: the qualifying candidate is packed at the exact
// release version (DEC-317 (a13) Q1 A), so the version is 1.0.0 with no prerelease.
//
// The second binding, the signed attestation, is checked by `gh attestation verify` in the
// workflow step that runs this script: the attestation must be signed by the workflow at S, for
// the ref the receipt names, and its subject must be these bytes.
//
// Exit codes: 0 verified and staged, 1 refuse, 2 usage.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { candidateFilename } from "./candidate-receipt.mjs";
import { isMain } from "./is-main.mjs";
import { escapeCommand } from "./release-plan.mjs";

/** The candidate producer: the file release.yml packs a candidate from (never a display name). */
export const CANDIDATE_WORKFLOW_PATH = ".github/workflows/release.yml";
/** The exact release version a qualifying candidate packs, and the only version release-from-candidate accepts. */
export const QUALIFYING_VERSION = "1.0.0";
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const VERSION = /^1\.0\.0(-rc\.[1-9][0-9]*)?$/;
const NAME = "@opum-ai/core";
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const RECEIPT_KEYS = ["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "tarballs"];
const TARBALL_KEYS = ["name", "version", "filename", "integrity", "attestation_id"];

/** `sha512-<base64>` exactly as npm writes dist.integrity. */
export function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const str = (value) => (typeof value === "string" ? value : "");

/** Every reason the stored candidate is not this release's bytes; empty means it is. */
export function candidateStagingProblems(receipt, { tarball, repository, runId, sha, version } = {}) {
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    return ["the candidate receipt is not an object; an unreadable receipt is not a proven candidate"];
  const problems = [];
  if (Object.keys(receipt).sort().join() !== RECEIPT_KEYS.slice().sort().join())
    problems.push(`the receipt keys [${Object.keys(receipt)}] are not exactly [${RECEIPT_KEYS}]`);
  if (!REPOSITORY.test(str(repository))) problems.push(`the repository ${JSON.stringify(repository)} is not owner/name`);
  else if (receipt.repository !== repository) problems.push(`the receipt belongs to '${str(receipt.repository)}', not '${repository}'; refusing`);
  if (receipt.workflow !== CANDIDATE_WORKFLOW_PATH)
    problems.push(`the receipt's workflow is ${JSON.stringify(receipt.workflow)}, not ${JSON.stringify(CANDIDATE_WORKFLOW_PATH)}; it was not packed by release.yml`);
  if (!COUNT.test(str(runId))) problems.push(`the candidate run id ${JSON.stringify(runId)} is not a plain positive integer`);
  else if (receipt.run_id !== Number(runId)) problems.push(`the receipt is run ${JSON.stringify(receipt.run_id)}, not the requested ${runId}`);
  if (!Number.isSafeInteger(receipt.run_attempt) || receipt.run_attempt < 1) problems.push(`the receipt's run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer`);
  if (!BRANCH.test(str(receipt.ref))) problems.push(`the receipt's ref ${JSON.stringify(receipt.ref)} is not a named branch ref (refs/heads/<name>)`);
  if (!SHA.test(str(sha))) problems.push(`the release's proven sha ${JSON.stringify(sha)} is not 40 lowercase hex characters`);
  if (!VERSION.test(str(version))) problems.push(`the release version ${JSON.stringify(version)} is not 1.0.0 or 1.0.0-rc.N`);
  else if (version !== QUALIFYING_VERSION)
    problems.push(`the release version is ${JSON.stringify(version)}; a stored candidate stages its own bytes, and only the qualifying ${QUALIFYING_VERSION} candidate (no prerelease) is staged`);
  const tarballs = receipt.tarballs;
  if (!Array.isArray(tarballs) || tarballs.length !== 1) {
    problems.push(`the receipt carries ${Array.isArray(tarballs) ? tarballs.length : 0} tarballs, expected exactly 1`);
    return problems;
  }
  const entry = tarballs[0];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    problems.push("the receipt's tarball entry is not an object");
    return problems;
  }
  if (Object.keys(entry).sort().join() !== TARBALL_KEYS.slice().sort().join())
    problems.push(`the tarball entry keys [${Object.keys(entry)}] are not exactly [${TARBALL_KEYS}]`);
  if (entry.name !== NAME) problems.push(`the tarball is ${JSON.stringify(entry.name)}, not ${NAME}`);
  if (entry.version !== version) problems.push(`the stored candidate is ${str(entry.version)}, not the release version ${JSON.stringify(version)}`);
  if (!INTEGRITY.test(str(entry.integrity))) problems.push(`the receipt's integrity ${JSON.stringify(entry.integrity)} is not sha512-<base64>`);
  if (!ATTESTATION_ID.test(str(entry.attestation_id))) problems.push(`the receipt's attestation_id ${JSON.stringify(entry.attestation_id)} is not a GitHub attestation id`);
  const expected = candidateFilename(NAME, str(version));
  if (entry.filename !== expected) problems.push(`the receipt's filename ${JSON.stringify(entry.filename)} is not ${JSON.stringify(expected)}`);
  const file = str(tarball);
  if (file === "" || basename(file) !== expected) problems.push(`the stored tarball ${JSON.stringify(file)} is not ${JSON.stringify(expected)}`);
  if (problems.length) return problems;
  // The artifact holds the tarball alone: a second file in the candidate's directory is not ours.
  let entries;
  try {
    entries = readdirSync(dirname(file));
  } catch (error) {
    return [`the stored candidate directory is unreadable: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (entries.join() !== expected) problems.push(`the candidate directory holds [${entries}], not exactly [${expected}]`);
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    return [`the stored tarball is unreadable: ${error instanceof Error ? error.message : String(error)}`];
  }
  const computed = sha512Integrity(bytes);
  if (computed !== entry.integrity) problems.push(`the stored tarball's ${computed} is not the receipt's integrity (${entry.integrity}); refusing`);
  return problems;
}

/**
 * `git merge-base --is-ancestor <sha> <ref>` over the checkout: the candidate's commit must be
 * reachable from main (or be main's head), so dev may keep moving after the candidate was packed
 * (DEC-317 (a13) Q2 A). `run` throws on a non-ancestor; tests inject it.
 */
export function reachableProblems(sha, ref, run = (a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { stdio: "ignore" })) {
  if (typeof ref !== "string" || ref === "") return ["no reachability ref was given; the candidate's commit cannot be checked against main"];
  if (!SHA.test(str(sha))) return [`the candidate's SHA ${JSON.stringify(sha)} is not 40 lowercase hex characters`];
  let result;
  try {
    result = run(sha, ref);
  } catch (error) {
    return [`could not check whether ${sha} is reachable from ${ref}: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (result !== undefined && (typeof result === "object" || typeof result === "number")) {
    const status = typeof result === "number" ? result : result.status;
    if (status !== 0) return [`the candidate's SHA ${sha} is not reachable from ${ref}; a release stages a candidate whose commit is in main's history (or is its head)`];
    return [];
  }
  return [];
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--receipt", "--tarball", "--repository", "--run-id", "--sha", "--version", "--reachable-from", "--out"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || argv.length !== 16 || ["receipt", "tarball", "repository", "run-id", "sha", "version", "reachable-from", "out"].some((name) => !flag(name))) {
    console.error("usage: verify-candidate.mjs --receipt <file> --tarball <file> --repository <owner/name> --run-id <digits> --sha <40-hex> --version <1.0.0> --reachable-from <ref> --out <dir>");
    return 2;
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(flag("receipt"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the candidate receipt is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  const tarball = flag("tarball");
  const sha = flag("sha");
  const problems = candidateStagingProblems(receipt, {
    tarball,
    repository: flag("repository"),
    runId: flag("run-id"),
    sha,
    version: flag("version"),
  });
  problems.push(...reachableProblems(receipt?.sha, flag("reachable-from")));
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${escapeCommand(problem)}`);
    return 1;
  }
  if (receipt.sha !== sha) {
    // The stored bytes are from S; the release run's own sha is M. They differ by design (Q2 A),
    // so this is not a mismatch; what must hold is that S is in main's history, checked above.
    console.log(`staging the candidate packed at ${receipt.sha} (release run at ${sha})`);
  }
  const out = flag("out");
  try {
    mkdirSync(out, { recursive: true });
    const filename = basename(tarball);
    if (existsSync(join(out, filename))) {
      console.error(`::error::${escapeCommand(`${join(out, filename)} already exists; refusing to overwrite it`)}`);
      return 1;
    }
    copyFileSync(tarball, join(out, filename));
  } catch (error) {
    console.error(`::error::${escapeCommand(`could not stage the stored tarball: ${error instanceof Error ? error.message : String(error)}`)}`);
    return 1;
  }
  console.log(`tarball_sha512=${receipt.tarballs[0].integrity}`);
  console.log(`candidate_sha=${receipt.sha}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
