#!/usr/bin/env node
// OCORE-43 (DEC-317 (a13), the stage-from-candidate path): stage the STORED candidate bytes
// instead of re-packing them. A candidate run uploads `candidate-tarballs` (the packed tarball)
// and `candidate-receipt` (candidate-receipt.json, whose sha512 was recomputed from the bytes it
// uploaded, and whose tarball entry names the signed build attestation the run created).
//
// This script is the release side of that contract. It re-reads the receipt, binds every field
// that identifies the run and the bytes, RECOMPUTES the sha512 of the stored tarball, requires the
// release run's head M to EQUAL the candidate's commit S (DEC-317 (a47)) and to be reachable from
// main, and only then copies the stored bytes into the release output directory. Nothing downstream can stage bytes this script
// did not hash, and no rc receipt can be staged: the qualifying candidate is packed at the exact
// release version (DEC-317 (a13) Q1 A): X.Y.Z with no prerelease, the version in package.json.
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
import { bindCandidateManifest, readCandidateTarball } from "./candidate-tarball.mjs";
import { isMain } from "./is-main.mjs";
import { escapeCommand } from "./release-plan.mjs";
import { VERSION_FORM, committedVersionProblems, isRc, isReleaseVersion } from "./release-version.mjs";

/** The candidate producer: the file release.yml packs a candidate from (never a display name). */
export const CANDIDATE_WORKFLOW_PATH = ".github/workflows/release.yml";
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const NAME = "@opum-ai/core";
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
/** The candidate's own run record (B1): the fields a swapped-in run could not match. */
const RUN_PATH = ".github/workflows/release.yml";
const RECEIPT_KEYS = ["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "rc", "tarballs"];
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
  if (!Number.isSafeInteger(receipt.rc) || receipt.rc < 1) problems.push(`the receipt's rc ${JSON.stringify(receipt.rc)} is not a positive integer (the candidate label N)`);
  if (!BRANCH.test(str(receipt.ref))) problems.push(`the receipt's ref ${JSON.stringify(receipt.ref)} is not a named branch ref (refs/heads/<name>)`);
  if (!SHA.test(str(sha))) problems.push(`the release's proven sha ${JSON.stringify(sha)} is not 40 lowercase hex characters`);
  if (!isReleaseVersion(version)) problems.push(`the release version ${JSON.stringify(version)} is not ${VERSION_FORM}`);
  else if (isRc(version))
    problems.push(`the release version is ${JSON.stringify(version)}; a stored candidate stages its own bytes, and only a qualifying X.Y.Z candidate (no prerelease) is staged`);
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
  if (computed !== entry.integrity) {
    problems.push(`the stored tarball's ${computed} is not the receipt's integrity (${entry.integrity}); refusing`);
  } else {
    // OCORE-55: a receipt written before the strict reader existed must not stage either. Re-read
    // the stored bytes and bind the manifest the tarball actually carries to the receipt's identity.
    try {
      const { manifest } = readCandidateTarball(bytes);
      bindCandidateManifest(manifest, { name: entry.name, version: entry.version, filename: expected });
    } catch (error) {
      problems.push(`the stored tarball does not bind to the receipt's manifest: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
}

/**
 * B1: the candidate's OWN run record, read from the API by the workflow. A run id and a receipt
 * that name the same run prove nothing about who produced the bytes (any run in the repository
 * can upload artifacts under those names), so the record must be this repository's
 * release.yml, dispatched from a named branch, successful, at the receipt's SHA, ref and attempt.
 */
export function candidateRunProblems(run, { repository, receipt } = {}) {
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return ["the candidate run record is not an object; a run that was not read is not a proven candidate"];
  const problems = [];
  const name = (value) => (value && typeof value === "object" ? value.full_name : undefined);
  if (!Number.isSafeInteger(run.id) || run.id < 1) problems.push(`the candidate run record's id ${JSON.stringify(run.id)} is not a positive integer`);
  if (run.path !== RUN_PATH) problems.push(`the candidate run's workflow path is ${JSON.stringify(run.path)}, not ${JSON.stringify(RUN_PATH)}`);
  if (name(run.repository) !== repository) problems.push(`the candidate run belongs to ${JSON.stringify(name(run.repository))}, not ${JSON.stringify(repository)}`);
  if (name(run.head_repository) !== repository) problems.push(`the candidate run's head repository is ${JSON.stringify(name(run.head_repository))}, not ${JSON.stringify(repository)}`);
  if (run.event !== "workflow_dispatch") problems.push(`the candidate run was triggered by ${JSON.stringify(run.event)}, not workflow_dispatch`);
  if (run.status !== "completed" || run.conclusion !== "success") problems.push(`the candidate run is ${JSON.stringify(run.status)}/${JSON.stringify(run.conclusion)}, not completed/success`);
  if (run.head_sha !== receipt?.sha) problems.push(`the candidate run's head_sha ${JSON.stringify(run.head_sha)} is not the receipt's sha ${JSON.stringify(receipt?.sha)}`);
  const branch = typeof receipt?.ref === "string" && receipt.ref.startsWith("refs/heads/") ? receipt.ref.slice("refs/heads/".length) : undefined;
  if (run.head_branch !== branch) problems.push(`the candidate run's head_branch ${JSON.stringify(run.head_branch)} is not the receipt's ref branch ${JSON.stringify(branch)}`);
  if (run.run_attempt !== receipt?.run_attempt) problems.push(`the candidate run's attempt ${JSON.stringify(run.run_attempt)} is not the receipt's run_attempt ${JSON.stringify(receipt?.run_attempt)}`);
  return problems;
}

/**
 * DEC-317 (a47): the release run's head M must EQUAL the candidate's commit S. The tag names S and
 * the provenance names M, and the packaged files are S's, so any difference refuses.
 */
export function candidateShaProblems(candidateSha, stagingSha) {
  if (!SHA.test(str(candidateSha))) return [`the candidate receipt's sha ${JSON.stringify(candidateSha)} is not 40 lowercase hex characters; it cannot be compared with the release commit`];
  if (!SHA.test(str(stagingSha))) return [`the release commit ${JSON.stringify(stagingSha)} is not 40 lowercase hex characters; it cannot be compared with the candidate's commit`];
  if (candidateSha !== stagingSha)
    return [`S != M: the candidate was packed at ${candidateSha}, but this release run is at ${stagingSha}. Pack a new candidate from the release commit.`];
  return [];
}

/**
 * `git merge-base --is-ancestor <sha> <ref>` over the checkout: M, the staging head, must be
 * reachable from a fresh read of main (or be its head). `run` throws on a non-ancestor; tests
 * inject it.
 */
export function reachableProblems(sha, ref, run = (a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { stdio: "ignore" })) {
  if (typeof ref !== "string" || ref === "") return ["no reachability ref was given; M, the staging head, cannot be checked against main"];
  if (!SHA.test(str(sha))) return [`M, the staging head, ${JSON.stringify(sha)} is not 40 lowercase hex characters`];
  let result;
  try {
    result = run(sha, ref);
  } catch (error) {
    return [`could not check whether ${sha} is reachable from ${ref}: ${error instanceof Error ? error.message : String(error)}`];
  }
  // Fail closed (N4): an undefined or unreadable result proves nothing.
  if (result === undefined || result === null) return [`the reachability check for ${sha} against ${ref} returned no result; refusing`];
  const status = typeof result === "number" ? result : result.status;
  if (status !== 0) return [`M, the staging head, ${sha} is not reachable from ${ref}; a release is dispatched from main`];
  return [];
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--receipt", "--run-json", "--tarball", "--repository", "--run-id", "--sha", "--version", "--head-reachable-from", "--manifest", "--out"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || argv.length !== 20 || ["receipt", "run-json", "tarball", "repository", "run-id", "sha", "version", "head-reachable-from", "manifest", "out"].some((name) => !flag(name))) {
    console.error("usage: verify-candidate.mjs --receipt <file> --run-json <file> --tarball <file> --repository <owner/name> --run-id <digits> --sha <40-hex> --version <X.Y.Z> --head-reachable-from <fresh origin/main> --manifest <package.json> --out <dir>");
    return 2;
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(flag("receipt"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the candidate receipt is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  let run;
  try {
    run = JSON.parse(readFileSync(flag("run-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the candidate run record is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(flag("manifest"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`package.json is unreadable: ${error instanceof Error ? error.message : error}`)}`);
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
  // A version that is no release version at all is already named above.
  if (isReleaseVersion(flag("version"))) problems.push(...committedVersionProblems(flag("version"), manifest));
  problems.push(...candidateRunProblems(run, { repository: flag("repository"), receipt }));
  // (i) M, the release commit, is S, and (ii) M is on a fresh read of main.
  problems.push(...candidateShaProblems(receipt?.sha, sha));
  problems.push(...reachableProblems(sha, flag("head-reachable-from")));
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${escapeCommand(problem)}`);
    return 1;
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
    // N3: the staged copy must hash to the receipt's integrity before anything can publish it.
    const staged = sha512Integrity(readFileSync(join(out, filename)));
    if (staged !== receipt.tarballs[0].integrity) {
      console.error(`::error::${escapeCommand(`the staged copy's ${staged} is not the receipt's integrity (${receipt.tarballs[0].integrity}); refusing`)}`);
      return 1;
    }
  } catch (error) {
    console.error(`::error::${escapeCommand(`could not stage the stored tarball: ${error instanceof Error ? error.message : String(error)}`)}`);
    return 1;
  }
  console.log(`tarball_sha512=${receipt.tarballs[0].integrity}`);
  console.log(`candidate_sha=${receipt.sha}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
