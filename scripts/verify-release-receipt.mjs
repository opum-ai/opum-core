#!/usr/bin/env node
// OCORE-43 (DEC-317 (a13) Q2 A): the post-approval half of release-from-candidate. The staging
// run at M published the stored candidate's bytes, and npm's provenance documents that publish
// run at M -- nothing here makes provenance name a SHA it did not run at. The TAG, though, belongs
// at the candidate's own commit S, the commit the candidate run really ran at. Staging refuses
// unless S equals M (DEC-317 (a47)), so the two name one commit.
//
// This script reads the candidate receipt the staging run re-uploaded and proves S is the commit
// for the bytes that were actually published: the receipt's integrity must equal the registry's
// served dist.integrity for the exact qualifying version (X.Y.Z, never a prerelease), whose bytes
// G3 has already bound to the published package. It then prints `tag_sha=S`, and the finalize job
// tags that SHA. A receipt that is unreadable, an rc receipt, or a receipt whose integrity is not
// the served one is a refusal, never a tag at a guessed commit.
import { readFileSync } from "node:fs";

import { isMain } from "./is-main.mjs";
import { escapeCommand } from "./release-plan.mjs";
import { VERSION_FORM, isRc, isReleaseVersion } from "./release-version.mjs";
import { fetchRegistryJson, readSpec } from "./verify-attestation.mjs";

export const RELEASE_PACKAGE = "@opum-ai/core";
export const RELEASE_REPOSITORY = "opum-ai/opum-core";
export const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
const SPEC = /^@opum-ai\/core@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const RECEIPT_KEYS = ["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "rc", "tarballs"];
const TARBALL_KEYS = ["name", "version", "filename", "integrity", "attestation_id"];

const str = (value) => (typeof value === "string" ? value : "");

/** Every reason the receipt cannot name the tag's commit; empty means it can. */
export function releaseReceiptProblems(receipt, { spec, servedIntegrity, candidateRunId, stagingSha } = {}) {
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    return ["the candidate receipt is not an object; an unreadable receipt cannot name the tag's commit"];
  const problems = [];
  if (Object.keys(receipt).sort().join() !== RECEIPT_KEYS.slice().sort().join())
    problems.push(`the receipt keys [${Object.keys(receipt)}] are not exactly [${RECEIPT_KEYS}]`);
  const match = typeof spec === "string" ? SPEC.exec(spec) : null;
  if (!match) problems.push(`the spec ${JSON.stringify(spec)} is not ${RELEASE_PACKAGE}@<version>`);
  else if (!isReleaseVersion(match[1]) || isRc(match[1]))
    problems.push(`the release spec is ${RELEASE_PACKAGE}@${match[1]}; only a qualifying X.Y.Z candidate can be tagged (an rc candidate is for trying out)`);
  if (receipt.repository !== RELEASE_REPOSITORY) problems.push(`the receipt belongs to ${JSON.stringify(receipt.repository)}, not ${RELEASE_REPOSITORY}`);
  if (receipt.workflow !== RELEASE_WORKFLOW_PATH) problems.push(`the receipt's workflow is ${JSON.stringify(receipt.workflow)}, not ${JSON.stringify(RELEASE_WORKFLOW_PATH)}`);
  if (!Number.isSafeInteger(receipt.run_id) || receipt.run_id < 1) problems.push(`the receipt's run_id ${JSON.stringify(receipt.run_id)} is not a positive integer`);
  if (candidateRunId !== undefined) {
    if (!/^[1-9][0-9]{0,17}$/.test(str(candidateRunId))) problems.push(`the declared candidate run id ${JSON.stringify(candidateRunId)} is not a plain positive integer`);
    else if (receipt.run_id !== Number(candidateRunId)) problems.push(`the receipt is run ${JSON.stringify(receipt.run_id)}, not the declared candidate ${candidateRunId}`);
  }
  if (!Number.isSafeInteger(receipt.run_attempt) || receipt.run_attempt < 1) problems.push(`the receipt's run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer`);
  if (!BRANCH.test(str(receipt.ref))) problems.push(`the receipt's ref ${JSON.stringify(receipt.ref)} is not a named branch ref (refs/heads/<name>)`);
  if (!SHA.test(str(receipt.sha))) problems.push(`the receipt's sha ${JSON.stringify(receipt.sha)} is not 40 lowercase hex characters`);
  if (!SHA.test(str(stagingSha))) problems.push(`the staging run's commit ${JSON.stringify(stagingSha)} is not 40 lowercase hex characters; the candidate's commit cannot be compared with it`);
  else if (receipt.sha !== stagingSha)
    problems.push(`S != M: the candidate receipt names commit ${str(receipt.sha)}, but the staging run is at ${stagingSha}; they must be the same commit (DEC-317 (a47))`);
  if (!Number.isSafeInteger(receipt.rc) || receipt.rc < 1) problems.push(`the receipt's rc ${JSON.stringify(receipt.rc)} is not a positive integer (the candidate label N)`);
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
  if (entry.name !== RELEASE_PACKAGE) problems.push(`the tarball is ${JSON.stringify(entry.name)}, not ${RELEASE_PACKAGE}`);
  if (!isReleaseVersion(entry.version)) problems.push(`the receipt's version ${JSON.stringify(entry.version)} is not ${VERSION_FORM}`);
  else if (isRc(entry.version)) problems.push(`the receipt's version is ${JSON.stringify(entry.version)}; an rc candidate can never qualify, so it cannot be tagged`);
  if (match && entry.version !== match[1]) problems.push(`the receipt's version ${JSON.stringify(entry.version)} is not the published ${JSON.stringify(match[1])}`);
  if (!INTEGRITY.test(str(entry.integrity))) problems.push(`the receipt's integrity ${JSON.stringify(entry.integrity)} is not sha512-<base64>`);
  if (!ATTESTATION_ID.test(str(entry.attestation_id))) problems.push(`the receipt's attestation_id ${JSON.stringify(entry.attestation_id)} is not a GitHub attestation id`);
  if (!INTEGRITY.test(str(servedIntegrity))) problems.push(`the registry's served dist.integrity ${JSON.stringify(servedIntegrity)} is not sha512-<base64>`);
  else if (entry.integrity !== servedIntegrity)
    problems.push(`the receipt's integrity ${str(entry.integrity)} is not the registry's served dist.integrity ${servedIntegrity}; the candidate did not pack the published bytes`);
  return problems;
}

/** Read the registry's served integrity for the spec, then judge the receipt against it. */
export async function verifyReleaseReceipt({ receipt, spec, candidateRunId, stagingSha, fetchJson = fetchRegistryJson }) {
  const read = await readSpec(spec, fetchJson);
  if (!read.ok) return { code: 1, problems: [`could not read the published ${RELEASE_PACKAGE} version: ${read.problem}`], servedIntegrity: undefined };
  const problems = releaseReceiptProblems(receipt, { spec, servedIntegrity: read.integrity, candidateRunId, stagingSha });
  if (problems.length) return { code: 1, problems, servedIntegrity: read.integrity };
  return { code: 0, problems: [], servedIntegrity: read.integrity };
}

async function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--receipt", "--spec", "--candidate-run-id", "--staging-sha"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || argv.length !== 8 || !flag("receipt") || !flag("spec") || !flag("candidate-run-id") || !flag("staging-sha")) {
    console.error("usage: verify-release-receipt.mjs --receipt <file> --spec @opum-ai/core@X.Y.Z --candidate-run-id <digits> --staging-sha <40-hex>");
    return 2;
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(flag("receipt"), "utf8"));
  } catch (error) {
    console.error(`::error::${escapeCommand(`the candidate receipt is unreadable: ${error instanceof Error ? error.message : error}`)}`);
    return 1;
  }
  const { code, problems } = await verifyReleaseReceipt({ receipt, spec: flag("spec"), candidateRunId: flag("candidate-run-id"), stagingSha: flag("staging-sha") });
  if (code !== 0) {
    for (const problem of problems) console.error(`::error::${escapeCommand(problem)}`);
    return 1;
  }
  console.log(`tag_sha=${receipt.sha}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
