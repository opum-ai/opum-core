// OCORE-40: the pack-only candidate's receipt (DEC-317 Q11 and (a13)).
//
// A candidate is the packed tarball from a named commit, and its identity is the
// integrity set, never the version. This script writes `candidate-receipt.json`
// beside a tarball that the same workflow run uploads, and it RECOMPUTES the
// tarball's sha512 itself: the integrity recorded is the hash of the bytes on
// disk, and any disagreement with the digest the pack step computed refuses the
// run (a value it cannot verify is a refusal, never a pass).
//
// The receipt's keys are fixed by the candidate contract: repository, workflow,
// run_id, run_attempt, ref (github.ref), sha (40 lowercase hex) and tarballs[],
// each tarball carrying name, version, filename, integrity and attestation_id.
// Integrity is `sha512-<base64>`, the exact form of npm's dist.integrity;
// attestation_id is the id of the signed build-provenance attestation the
// candidate run created for the bytes it uploaded (DEC-317 (a13), OCORE-43).
//
// The qualifying candidate is packed at the EXACT release version (1.0.0), so its
// bytes are the bytes that ship; an rc version is plumbing only and can never
// qualify. N is not part of the version (DEC-317 (a13) Q1 A).
//
// `workflow` is the workflow FILE PATH (`.github/workflows/release.yml`), never a
// display name (OCORE-42, the ruled N5): a workflow's `name:` is a free-text label
// that another file can carry, while the path names the one file that ran. It is
// derived from GITHUB_WORKFLOW_REF (`<owner>/<repo>/<path>@<ref>`) by stripping
// the repository prefix and the `@refs/...` suffix; a value that does not yield a
// path matching `^\.github/workflows/[^/]+\.ya?ml$` is a refusal, never a fallback.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { isMain } from "./is-main.mjs";
import { bindCandidateManifest, candidateFilename, readCandidateTarball } from "./candidate-tarball.mjs";
import { escapeCommand } from "./release-plan.mjs";

// Kept as a re-export so verify-candidate.mjs and the tests can keep importing the
// filename helper from this module; the implementation now lives beside the strict
// reader whose binding it feeds.
export { candidateFilename };

const SHA = /^[0-9a-f]{40}$/;
/**
 * A named branch ref, never a tag: the whole point of a candidate dispatch. This is everything
 * the gate admits under `refs/heads/*` that a git ref can legally hold (no whitespace or control
 * characters), so a legal name such as `foo@bar` cannot pass the gate and fail here.
 */
const BRANCH = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The workflow file path: one file directly in .github/workflows, never a display name. */
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;
/** The `@refs/...` suffix of GITHUB_WORKFLOW_REF: a git ref, no whitespace or control characters. */
const WORKFLOW_REF_SUFFIX = /^@refs\/[^\s\x00-\x1f\x7f]+$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
/** The candidate contract's package name is scoped (@opum-ai/core). */
const NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
/**
 * The candidate version: the exact release version (the qualifying candidate, whose bytes are
 * the bytes that ship) or a 1.0.0-rc.N for a plumbing run, which can never qualify.
 */
const CANDIDATE_VERSION = /^1\.0\.0(-rc\.[1-9][0-9]*)?$/;
/** The exact form of npm's dist.integrity for a sha512 digest. */
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
/** A GitHub attestation id, recorded as an opaque string (numeric today, never parsed). */
const ATTESTATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
/** The candidate label N (B2): a positive integer carried IN the receipt, identical across the fleet's receipts. */
const RC = /^[1-9][0-9]*$/;

/** `sha512-<base64>` exactly as npm writes dist.integrity. */
export function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const fail = (message) => {
  throw new Error(message);
};
const string = (value, name) => {
  if (typeof value !== "string" || value === "") fail(`${name} is empty or not a string`);
  return value;
};

/**
 * Derive the workflow FILE PATH from GITHUB_WORKFLOW_REF (`<owner>/<repo>/<path>@<ref>`).
 * The reference must sit under `repository`, carry an `@refs/...` suffix, and the remainder
 * must be one file directly in `.github/workflows` with a `.yml` or `.yaml` extension.
 * Anything else refuses: there is no fallback to `github.workflow` or `GITHUB_WORKFLOW`
 * (the display name), because a display name does not identify the file that ran.
 */
export function workflowPathFromRef(repository, workflowRef) {
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) fail(`repository ${JSON.stringify(repository)} is not owner/name`);
  const ref = string(workflowRef, "workflow_ref");
  const prefix = `${repository}/`;
  if (!ref.startsWith(prefix))
    fail(`workflow_ref ${JSON.stringify(ref)} does not start with ${JSON.stringify(prefix)} (GITHUB_WORKFLOW_REF is <owner>/<repo>/<path>@<ref>)`);
  const rest = ref.slice(prefix.length);
  const at = rest.indexOf("@refs/");
  if (at === -1) fail(`workflow_ref ${JSON.stringify(ref)} carries no @refs/... suffix`);
  const path = rest.slice(0, at);
  if (!WORKFLOW_REF_SUFFIX.test(rest.slice(at))) fail(`workflow_ref ${JSON.stringify(ref)} has a malformed @refs/... suffix`);
  if (!WORKFLOW_PATH.test(path))
    fail(`workflow_ref ${JSON.stringify(ref)} does not name one file in .github/workflows with a .yml or .yaml extension (got ${JSON.stringify(path)})`);
  return path;
}

/**
 * Validate every receipt input, recompute the tarball's integrity, and return
 * the receipt object. Throws on any missing, malformed or mismatched value.
 */
export function buildCandidateReceipt(input) {
  const repository = string(input.repository, "repository");
  if (!REPOSITORY.test(repository)) fail(`repository ${JSON.stringify(repository)} is not owner/name`);
  const workflow = workflowPathFromRef(repository, input.workflowRef);
  const runId = string(input.runId, "run_id");
  if (!COUNT.test(runId) || !Number.isSafeInteger(Number(runId))) fail(`run_id ${JSON.stringify(runId)} is not a positive integer`);
  const runAttempt = string(input.runAttempt, "run_attempt");
  if (!COUNT.test(runAttempt) || !Number.isSafeInteger(Number(runAttempt))) fail(`run_attempt ${JSON.stringify(runAttempt)} is not a positive integer`);
  const ref = string(input.ref, "ref");
  if (ref === "refs/tags" || ref.startsWith("refs/tags/")) fail(`ref ${JSON.stringify(ref)} is a tag; a candidate is dispatched from a named branch ref`);
  if (!BRANCH.test(ref)) fail(`ref ${JSON.stringify(ref)} is not a named branch ref (refs/heads/<name>)`);
  const sha = string(input.sha, "sha");
  if (!SHA.test(sha)) fail(`sha ${JSON.stringify(sha)} is not 40 lowercase hex characters`);
  const name = string(input.name, "name");
  if (!NAME.test(name)) fail(`name ${JSON.stringify(name)} is not a scoped package name`);
  const version = string(input.version, "version");
  if (!CANDIDATE_VERSION.test(version))
    fail(`version ${JSON.stringify(version)} is not 1.0.0 (the exact release version a qualifying candidate packs) or 1.0.0-rc.N (plumbing only)`);
  const tarball = string(input.tarball, "tarball");
  const filename = basename(tarball);
  const expected = candidateFilename(name, version);
  if (filename !== expected) fail(`tarball ${JSON.stringify(filename)} is not ${JSON.stringify(expected)} for ${name}@${version}`);
  const integrity = string(input.integrity, "integrity");
  if (!INTEGRITY.test(integrity)) fail(`integrity ${JSON.stringify(integrity)} is not sha512-<base64>`);
  const attestationId = string(input.attestationId, "attestation_id");
  if (!ATTESTATION_ID.test(attestationId)) fail(`attestation_id ${JSON.stringify(attestationId)} is not a GitHub attestation id`);
  const rc = string(input.rc, "rc");
  if (!RC.test(rc) || !Number.isSafeInteger(Number(rc))) fail(`rc ${JSON.stringify(rc)} is not a positive integer (the candidate label N)`);
  let bytes;
  try {
    bytes = readFileSync(tarball);
  } catch (error) {
    fail(`could not read the tarball ${JSON.stringify(tarball)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const computed = sha512Integrity(bytes);
  if (computed !== integrity)
    fail(`the tarball's ${computed} is not the integrity this run computed (${integrity}); the receipt and the uploaded bytes must agree`);
  // OCORE-55: the receipt's identity comes from the packed manifest, not from the
  // caller's flags. Read the tarball strictly and refuse any shape npm's own reader
  // and this one could disagree about, then bind name, version and filename to what
  // the tarball actually says.
  const { manifest } = readCandidateTarball(bytes);
  bindCandidateManifest(manifest, { name, version, filename });

  return {
    repository,
    workflow,
    run_id: Number(runId),
    run_attempt: Number(runAttempt),
    ref,
    sha,
    rc: Number(rc),
    tarballs: [{ name: manifest.name, version: manifest.version, filename, integrity: computed, attestation_id: attestationId }],
  };
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const out = flag("out");
  try {
    const receipt = buildCandidateReceipt({
      repository: flag("repository"),
      workflowRef: flag("workflow-ref"),
      runId: flag("run-id"),
      runAttempt: flag("run-attempt"),
      ref: flag("ref"),
      sha: flag("sha"),
      name: flag("name"),
      version: flag("version"),
      tarball: flag("tarball"),
      integrity: flag("integrity"),
      attestationId: flag("attestation-id"),
      rc: flag("rc"),
    });
    if (out === undefined || out === "") {
      console.error("usage: candidate-receipt.mjs --repository <owner/name> --workflow-ref <owner/name/.github/workflows/file.yml@refs/...> --run-id <id> --run-attempt <n> --ref <refs/heads/...> --sha <40-hex> --name <@scope/name> --version <1.0.0|1.0.0-rc.N> --tarball <file> --integrity <sha512-...> --attestation-id <id> --rc <n> --out <file>");
      return 2;
    }
    writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(`candidate receipt: ${receipt.tarballs[0].name}@${receipt.tarballs[0].version} ${receipt.tarballs[0].integrity} attestation ${receipt.tarballs[0].attestation_id} at ${receipt.ref} ${receipt.sha}`);
    return 0;
  } catch (error) {
    console.error(`::error::${escapeCommand(error instanceof Error ? error.message : error)}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
