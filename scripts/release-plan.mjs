#!/usr/bin/env node
// OCORE-18: the credential job's decisions, kept out of the workflow so each is
// testable both ways without a registry, a token or a runner. Every subcommand
// exits 0 to proceed and 1 to refuse, printing ONE escaped `::error::` line; a
// value it cannot read is a refusal, never a pass (DEC-331, fail closed).
//
//   inputs   the gate and package outputs and the dispatch inputs are present
//            and well-formed (an empty or malformed value refuses)
//   plan     the release is allowed against the registry's dist-tags and versions (the
//            version is not live, and is higher than the one at latest):
//            tag=release-candidate needs an rc version, tag=latest needs a
//            stable one, and BOTH refuse an absent prior `latest` (a first rc
//            staged to an unregistered name could set `latest` to the rc;
//            OCORE-2 reserves the name with a 0.0.0 stub first)
//   staged   `npm stage list --json` shows this version is not already staged
//   tarball  the packed manifest is the release copy of @opum-ai/core
//   environment  the npm-release environment has a custom deployment branch/tag policy
//            (GET /repos/{repo}/environments/npm-release) AND that policy admits exactly one
//            ref, the branch `main` (GET .../deployment-branch-policies): a 404, a 403, any
//            other status, an unreadable body, custom_branch_policies not true, or any list
//            but exactly [{name: "main", type: "branch"}] refuses (OCORE-20b2a; pattern:
//            opum-context's OCTX-853 preflight)
import { readFileSync } from "node:fs";

import { isMain } from "./is-main.mjs";
import { assertManifest } from "./check-package.mjs";
import { RELEASE_VERSION, VERSION_FORM, isHigher, isRc } from "./release-version.mjs";

export const TAGS = Object.freeze(["release-candidate", "latest"]);
const SHA1 = /^[0-9a-f]{40}$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** The grammar the workflow's own bash re-check must equal (a test pins it). */
export const GRAMMAR = Object.freeze({ sha1: SHA1.source, sha512: SHA512.source });

/** An untrusted value must not start a workflow command: one line, no raw %. */
export function escapeCommand(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Throws on a missing or malformed dispatch input or upstream job output. */
export function checkInputs({ version, tag, provenSha, sha512 }) {
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not ${VERSION_FORM}`);
  if (!TAGS.includes(tag)) throw new Error(`tag ${JSON.stringify(tag)} is not one of ${TAGS.join(", ")}`);
  if (typeof provenSha !== "string" || !SHA1.test(provenSha))
    throw new Error(`the gate's proven_sha ${JSON.stringify(provenSha)} is empty or not 40 hex characters`);
  if (typeof sha512 !== "string" || !SHA512.test(sha512))
    throw new Error(`the package job's tarball_sha512 ${JSON.stringify(sha512)} is empty or not sha512-<base64>`);
}

/** Throws when this release must not go ahead against the registry's dist-tags. */
export function planRelease({ version, tag, status, distTags, versions }) {
  if (!TAGS.includes(tag)) throw new Error(`tag ${JSON.stringify(tag)} is not one of ${TAGS.join(", ")}`);
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not ${VERSION_FORM}`);
  if (tag === "latest" && isRc(version))
    throw new Error(`promotion refuses the prerelease ${version}: only a stable version goes under latest`);
  if (tag === "release-candidate" && !isRc(version))
    throw new Error(`${version} is stable and cannot be staged under release-candidate`);
  if (status === 404)
    throw new Error("@opum-ai/core has no prior latest (the name is unregistered): publish the 0.0.0 stub first (OCORE-2); a first publish sets latest whatever tag is used");
  if (status !== 200) throw new Error(`the registry answered ${status} for the package; an unreadable registry is not a pass`);
  if (distTags === null || typeof distTags !== "object" || Array.isArray(distTags))
    throw new Error("the dist-tags answer is not an object");
  if (typeof distTags.latest !== "string" || distTags.latest === "")
    throw new Error("@opum-ai/core has no prior latest dist-tag, so a first publish could set latest to this version");
  for (const [name, value] of Object.entries(distTags))
    if (value === version) throw new Error(`${version} is already live under the dist-tag ${name}`);
  if (versions === null || typeof versions !== "object" || Array.isArray(versions))
    throw new Error("the list of published versions is not an object; an unreadable list is not 'not live'");
  if (Object.hasOwn(versions, version)) throw new Error(`${version} is already live on the registry`);
  if (!RELEASE_VERSION.test(distTags.latest))
    throw new Error(`latest is ${JSON.stringify(distTags.latest)}, not ${VERSION_FORM}; ${version} cannot be compared with it`);
  if (!isHigher(version, distTags.latest))
    throw new Error(`${version} is not higher than ${distTags.latest}, the version at latest`);
}

/** Throws when this version is already staged, or the list cannot be read. */
export function checkNotStaged(staged, version) {
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not ${VERSION_FORM}`);
  const shaped =
    Array.isArray(staged) &&
    staged.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry.version === "string");
  if (!shaped)
    throw new Error("`npm stage list --json` did not return a JSON list of objects with a string version; an unreadable list is not 'nothing staged'");
  if (staged.some((entry) => entry.version === version))
    throw new Error(`${version} is ALREADY STAGED: approve or reject it on npmjs.com; staging it again is not a resume`);
}

/** The packed manifest must be the release copy of @opum-ai/core. */
export function checkTarballManifest(manifest, version) {
  // Without a release version check-package takes its DEV branch and accepts
  // `"private": true`, so an absent or malformed version refuses here, on entry.
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not ${VERSION_FORM}`);
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest))
    throw new Error("the packed manifest is not an object");
  assertManifest(manifest, { release: version });
}

/**
 * Throws unless the npm-release environment is readable AND carries a custom deployment branch/tag
 * policy. An absent environment is an unguarded one (404); an unreadable one is not a configured one
 * (403, any other status, a body that is not an object).
 */
export function checkEnvironmentPolicy({ status, policy, branchesStatus, branches }) {
  if (status === 404)
    throw new Error("there is no npm-release environment (HTTP 404). An absent environment is an unguarded one: create it with a custom deployment branch/tag policy that admits main only before releasing");
  if (status === 403)
    throw new Error("the job token cannot read the npm-release environment (HTTP 403). An unreadable policy is not a configured one, so this refuses");
  if (status !== 200) throw new Error(`could not read the npm-release environment (HTTP ${status}); an unreadable policy is not a configured one`);
  if (policy === null || typeof policy !== "object" || Array.isArray(policy))
    throw new Error("the npm-release environment response is not an object; an unreadable policy is not a configured one");
  const bp = policy.deployment_branch_policy;
  const custom = bp !== null && typeof bp === "object" && !Array.isArray(bp) && bp.custom_branch_policies === true;
  if (!custom)
    throw new Error("the npm-release environment has no deployment branch/tag policy with custom_branch_policies: true; a wait timer or required reviewers alone leave every branch and tag deployable. Set the main-only policy before adding NPM_STAGE_TOKEN");
  if (branchesStatus === 404) throw new Error("the npm-release environment's deployment branch policies were not found (HTTP 404); an absent list is not a main-only one");
  if (branchesStatus === 403) throw new Error("the job token cannot read the npm-release deployment branch policies (HTTP 403); an unreadable list is not a main-only one");
  if (branchesStatus !== 200) throw new Error(`could not read the npm-release deployment branch policies (HTTP ${branchesStatus}); an unreadable list is not a main-only one`);
  const list = branches !== null && typeof branches === "object" && !Array.isArray(branches) ? branches.branch_policies : undefined;
  const only =
    branches !== null && typeof branches === "object" && branches.total_count === 1 && Array.isArray(list) && list.length === 1 &&
    list[0] !== null && typeof list[0] === "object" && list[0].name === "main" && list[0].type === "branch";
  if (!only)
    throw new Error("the npm-release deployment policy does not admit exactly the branch main (total_count 1, name main, type branch); any other list lets another ref deploy to the credential job");
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(`--${name}`);
    return at === -1 ? undefined : rest[at + 1];
  };
  const packument = () => (flag("status") === "200" ? readJson(flag("packument")) : null);
  try {
    if (command === "inputs")
      checkInputs({ version: flag("version"), tag: flag("tag"), provenSha: flag("proven-sha"), sha512: flag("sha512") });
    else if (command === "plan")
      planRelease({
        version: flag("version"),
        tag: flag("tag"),
        status: Number(flag("status")),
        distTags: packument()?.["dist-tags"] ?? null,
        versions: packument()?.versions,
      });
    else if (command === "staged") checkNotStaged(readJson(flag("staged")), flag("version"));
    else if (command === "environment")
      checkEnvironmentPolicy({
        status: Number(flag("status")),
        policy: Number(flag("status")) === 200 ? readJson(flag("policy")) : null,
        branchesStatus: Number(flag("branches-status")),
        branches: Number(flag("branches-status")) === 200 ? readJson(flag("branches")) : null,
      });
    else if (command === "tarball") checkTarballManifest(readJson(flag("manifest")), flag("version"));
    else {
      console.error("usage: release-plan.mjs inputs|plan|staged|environment|tarball ...");
      return 2;
    }
  } catch (error) {
    console.error(`::error::${escapeCommand(error instanceof Error ? error.message : error)}`);
    return 1;
  }
  console.log(`${command}: ok`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
