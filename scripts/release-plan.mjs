#!/usr/bin/env node
// OCORE-18: the credential job's decisions, kept out of the workflow so each is
// testable both ways without a registry, a token or a runner. Every subcommand
// exits 0 to proceed and 1 to refuse, printing ONE escaped `::error::` line; a
// value it cannot read is a refusal, never a pass (DEC-331, fail closed).
//
//   inputs   the gate and package outputs and the dispatch inputs are present
//            and well-formed (an empty or malformed value refuses)
//   plan     the release is allowed against the registry's dist-tags:
//            tag=release-candidate needs an rc version, tag=latest needs a
//            stable one, and BOTH refuse an absent prior `latest` (a first rc
//            staged to an unregistered name could set `latest` to the rc;
//            OCORE-2 reserves the name with a 0.0.0 stub first)
//   staged   `npm stage list --json` shows this version is not already staged
//   tarball  the packed manifest is the release copy of @opum-ai/core
import { readFileSync } from "node:fs";

import { isMain } from "./is-main.mjs";
import { assertManifest } from "./check-package.mjs";
import { RELEASE_VERSION } from "./prepare-release-manifest.mjs";

export const TAGS = Object.freeze(["release-candidate", "latest"]);
const SHA1 = /^[0-9a-f]{40}$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** The grammar the workflow's own bash re-check must equal (a test pins it). */
export const GRAMMAR = Object.freeze({ sha1: SHA1.source, sha512: SHA512.source });

/** An untrusted value must not start a workflow command: one line, no raw %. */
export function escapeCommand(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

const isRc = (version) => version.includes("-");

/** Throws on a missing or malformed dispatch input or upstream job output. */
export function checkInputs({ version, tag, provenSha, sha512 }) {
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not 1.0.0 or 1.0.0-rc.N`);
  if (!TAGS.includes(tag)) throw new Error(`tag ${JSON.stringify(tag)} is not one of ${TAGS.join(", ")}`);
  if (typeof provenSha !== "string" || !SHA1.test(provenSha))
    throw new Error(`the gate's proven_sha ${JSON.stringify(provenSha)} is empty or not 40 hex characters`);
  if (typeof sha512 !== "string" || !SHA512.test(sha512))
    throw new Error(`the package job's tarball_sha512 ${JSON.stringify(sha512)} is empty or not sha512-<base64>`);
}

/** Throws when this release must not go ahead against the registry's dist-tags. */
export function planRelease({ version, tag, status, distTags }) {
  if (!TAGS.includes(tag)) throw new Error(`tag ${JSON.stringify(tag)} is not one of ${TAGS.join(", ")}`);
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not 1.0.0 or 1.0.0-rc.N`);
  if (tag === "latest" && isRc(version))
    throw new Error(`promotion refuses the prerelease ${version}: only a stable version goes under latest`);
  if (tag === "release-candidate" && !isRc(version))
    throw new Error(`${version} is stable and cannot be staged under release-candidate`);
  if (status === 404)
    throw new Error("@opum-ai/core has no prior latest (the name is unregistered): publish the 0.0.0 stub first (OCORE-2); a first publish sets latest whatever tag is used");
  if (status !== 200) throw new Error(`the registry answered ${status} for the dist-tags; an unreadable registry is not a pass`);
  if (distTags === null || typeof distTags !== "object" || Array.isArray(distTags))
    throw new Error("the dist-tags answer is not an object");
  if (typeof distTags.latest !== "string" || distTags.latest === "")
    throw new Error("@opum-ai/core has no prior latest dist-tag, so a first publish could set latest to this version");
  for (const [name, value] of Object.entries(distTags))
    if (value === version) throw new Error(`${version} is already live under the dist-tag ${name}`);
}

/** Throws when this version is already staged, or the list cannot be read. */
export function checkNotStaged(staged, version) {
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(`version ${JSON.stringify(version)} is not 1.0.0 or 1.0.0-rc.N`);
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
    throw new Error(`version ${JSON.stringify(version)} is not 1.0.0 or 1.0.0-rc.N`);
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest))
    throw new Error("the packed manifest is not an object");
  assertManifest(manifest, { release: version });
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(`--${name}`);
    return at === -1 ? undefined : rest[at + 1];
  };
  try {
    if (command === "inputs")
      checkInputs({ version: flag("version"), tag: flag("tag"), provenSha: flag("proven-sha"), sha512: flag("sha512") });
    else if (command === "plan")
      planRelease({
        version: flag("version"),
        tag: flag("tag"),
        status: Number(flag("status")),
        distTags: flag("status") === "200" ? readJson(flag("dist-tags")) : null,
      });
    else if (command === "staged") checkNotStaged(readJson(flag("staged")), flag("version"));
    else if (command === "tarball") checkTarballManifest(readJson(flag("manifest")), flag("version"));
    else {
      console.error("usage: release-plan.mjs inputs|plan|staged|tarball ...");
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
