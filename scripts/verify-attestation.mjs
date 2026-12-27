#!/usr/bin/env node
// OCORE-19: G3 (DEC-331 (a5), opum-ai/opum-doc#2331). READ-ONLY and fail closed: it reads the
// SLSA provenance the registry serves for the released @opum-ai/core and refuses unless
//   (1) an attestation is found,
//   (2) its predicateType is https://slsa.dev/provenance/v1 (the registry label AND the decoded statement),
//   (3) its source repository is exactly opum-ai/opum-core,
//   (4) its source commit is the PROVEN SHA (the which-run proof's SHA the credential job checks
//       out), NOT the tag's peeled SHA (opum-ai/opum-doc#2321),
// and its subject is this package at the served dist.integrity. It does NOT verify the
// attestation signature: that is OCORE-21, after 1.0.0.
//
// The positive control, @opum-ai/lore@0.6.0, is judged IN THE SAME RUN against ITS OWN pinned
// repository and commit, and three negative arms (a wrong commit, a wrong repository, a wrong
// subject digest) must each be refused FOR THEIR OWN REASON, so a checker that cannot refuse
// cannot go green. Enforcement is mandatory: no flag, environment variable or option switches
// a check off, and no variable redefines the registry host.
//
// Exit codes: 0 verified, 1 refused, 2 usage.
import { isMain } from "./is-main.mjs";
import { escapeCommand } from "./release-plan.mjs";
import { RELEASE_VERSION, VERSION_FORM } from "./release-version.mjs";

export const RELEASE_PACKAGE = "@opum-ai/core";
export const RELEASE_REPOSITORY = "opum-ai/opum-core";
/** The control: measured on the registry 2026-12-10, matched to opum-tasks' G3 (opum-ai/opum-tasks#52). */
export const CONTROL = Object.freeze({
  spec: "@opum-ai/lore@0.6.0",
  repository: "opum-ai/lore-cli",
  commit: "59ba30e497f8e98aa6c6be022d9363fd718fb4ee",
});
export const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const REGISTRY_ORIGIN = "https://registry.npmjs.org";
const ATTESTATION_PATH = "/-/npm/v1/attestations/";
const SHA1 = /^[0-9a-f]{40}$/;
const SPEC = /^(@opum-ai\/[a-z0-9][a-z0-9-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const WRONG_COMMIT = "0".repeat(40);

/** The refusal codes. Each negative control is asserted by its code, not by a substring. */
export const REFUSAL = Object.freeze({
  NO_ATTESTATION: "no-attestation",
  PREDICATE_TYPE: "predicate-type",
  REPOSITORY: "repository",
  COMMIT: "commit",
  SUBJECT: "subject",
  EXPECTATION: "expectation",
  READ: "read",
});

const refuse = (refusal, problem) => ({ ok: false, refusal, problem });

/** `sha512-<base64>` as 128 lowercase hex characters; exactly one sha512 token, else null. */
export function sriToHex(sri) {
  if (typeof sri !== "string") return null;
  const sha512 = sri.trim().split(/\s+/).filter((token) => token.startsWith("sha512-"));
  if (sha512.length !== 1) return null;
  const hex = Buffer.from(sha512[0].slice("sha512-".length), "base64").toString("hex");
  return /^[0-9a-f]{128}$/.test(hex) ? hex : null;
}

/** `pkg:npm/%40opum-ai/core@1.0.0`: the scope's `@` is percent-encoded, as the registry writes it. */
export function purlFor(spec) {
  const match = typeof spec === "string" ? SPEC.exec(spec) : null;
  return match ? `pkg:npm/%40${match[1].slice(1)}@${match[2]}` : null;
}

/**
 * The binding check. `document` is the registry's attestation document. Every key is tested
 * for PRESENCE, and both expected values are validated first, so an empty comparand refuses
 * and `undefined === undefined` can never pass.
 */
export function checkBinding({ document, expectedRepository, expectedCommit, spec, expectedIntegrity }) {
  if (typeof expectedRepository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(expectedRepository))
    return refuse(REFUSAL.EXPECTATION, `expected source repository ${JSON.stringify(expectedRepository)} is not a valid owner/name`);
  if (typeof expectedCommit !== "string" || !SHA1.test(expectedCommit))
    return refuse(REFUSAL.EXPECTATION, `expected source commit ${JSON.stringify(expectedCommit)} is not 40 lowercase hex`);
  const expectedPurl = purlFor(spec);
  if (!expectedPurl) return refuse(REFUSAL.EXPECTATION, `the spec ${JSON.stringify(spec)} is not @opum-ai/<name>@<version>`);
  const expectedDigest = sriToHex(expectedIntegrity);
  if (!expectedDigest) return refuse(REFUSAL.EXPECTATION, "the served dist.integrity is not exactly one valid sha512, so the subject cannot be compared");

  // (1) no attestation found
  const entries = Array.isArray(document?.attestations) ? document.attestations : null;
  if (!entries || entries.length === 0) return refuse(REFUSAL.NO_ATTESTATION, "the registry served no attestations for this package");
  const slsa = entries.filter((entry) => entry?.predicateType === SLSA_PREDICATE_TYPE);
  const other = entries.filter((entry) => entry?.predicateType !== SLSA_PREDICATE_TYPE);
  // (2) a predicateType other than SLSA v1: none of the entries is SLSA, or more than one claims to be.
  if (slsa.length === 0)
    return refuse(REFUSAL.PREDICATE_TYPE, `no attestation has predicateType ${SLSA_PREDICATE_TYPE} (found ${other.map((e) => JSON.stringify(e?.predicateType)).join(", ")})`);
  if (slsa.length !== 1) return refuse(REFUSAL.PREDICATE_TYPE, `expected exactly one ${SLSA_PREDICATE_TYPE} attestation, found ${slsa.length}`);
  const payload = slsa[0]?.bundle?.dsseEnvelope?.payload;
  if (typeof payload !== "string" || payload === "")
    return refuse(REFUSAL.NO_ATTESTATION, "the SLSA attestation carries no bundle.dsseEnvelope.payload");
  let statement;
  try {
    statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch {
    return refuse(REFUSAL.NO_ATTESTATION, "the DSSE payload is not base64-encoded JSON");
  }
  // The label on the registry entry is not proof of what the statement says: an entry tagged
  // SLSA can wrap a statement of another type.
  if (statement?._type !== IN_TOTO_STATEMENT_TYPE)
    return refuse(REFUSAL.PREDICATE_TYPE, `the decoded statement _type is ${JSON.stringify(statement?._type)}, not ${IN_TOTO_STATEMENT_TYPE}`);
  if (statement?.predicateType !== SLSA_PREDICATE_TYPE)
    return refuse(REFUSAL.PREDICATE_TYPE, `the decoded statement predicateType is ${JSON.stringify(statement?.predicateType)}, not ${SLSA_PREDICATE_TYPE}`);

  // (3) the source repository, by exact string equality (no .git, trailing slash or case variant).
  const repository = statement?.predicate?.buildDefinition?.externalParameters?.workflow?.repository;
  if (typeof repository !== "string" || repository === "")
    return refuse(REFUSAL.REPOSITORY, "the SLSA statement names no workflow.repository");
  if (repository !== `https://github.com/${expectedRepository}`)
    return refuse(REFUSAL.REPOSITORY, `the provenance source repository ${JSON.stringify(repository)} is not https://github.com/${expectedRepository}`);

  // (4) the source commit: exactly one distinct gitCommit, and it is the expected one.
  const dependencies = statement?.predicate?.buildDefinition?.resolvedDependencies;
  const commits = new Set();
  for (const dependency of Array.isArray(dependencies) ? dependencies : []) {
    const commit = dependency?.digest?.gitCommit;
    if (typeof commit === "string" && commit !== "") commits.add(commit);
  }
  if (commits.size === 0) return refuse(REFUSAL.COMMIT, "the SLSA statement's resolvedDependencies name no digest.gitCommit");
  if (commits.size !== 1) return refuse(REFUSAL.COMMIT, `the SLSA statement names ${commits.size} distinct gitCommits, expected exactly one`);
  const [commit] = commits;
  if (commit !== expectedCommit) return refuse(REFUSAL.COMMIT, `the provenance source commit ${commit} is not the expected ${expectedCommit}`);

  // The subject ties the provenance to the exact tarball the registry serves.
  const subjects = statement?.subject;
  if (!Array.isArray(subjects) || subjects.length !== 1)
    return refuse(REFUSAL.SUBJECT, `the SLSA statement names ${Array.isArray(subjects) ? subjects.length : "no"} subjects, expected exactly one`);
  const subject = subjects[0];
  if (subject?.name !== expectedPurl)
    return refuse(REFUSAL.SUBJECT, `the statement subject ${JSON.stringify(subject?.name)} is not the required ${expectedPurl}`);
  const digest = subject?.digest?.sha512;
  if (typeof digest !== "string" || !/^[0-9a-f]{128}$/.test(digest))
    return refuse(REFUSAL.SUBJECT, "the statement subject has no 128-hex lowercase sha512 digest");
  if (digest !== expectedDigest)
    return refuse(REFUSAL.SUBJECT, `the statement subject sha512 ${digest} is not the served dist.integrity ${expectedDigest}`);
  return { ok: true };
}

/** Every registry read: a redirect is an error, so a read never follows to a host nobody validated. */
export async function fetchRegistryJson(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

/** The version document URL and the one attestation URL a spec may be read from, both on the pinned origin. */
export function registryUrls(spec) {
  const match = SPEC.exec(spec);
  if (!match) return null;
  const [, name, version] = match;
  const encoded = name.replace("/", "%2f");
  return {
    version: `${REGISTRY_ORIGIN}/${encoded}/${version}`,
    attestation: `${REGISTRY_ORIGIN}${ATTESTATION_PATH}${encoded}@${version}`,
  };
}

/** Read a spec's served dist.integrity and its attestation document. Never throws. */
export async function readSpec(spec, fetchJson) {
  const urls = registryUrls(spec);
  if (!urls) return refuse(REFUSAL.EXPECTATION, `the spec ${JSON.stringify(spec)} is not @opum-ai/<name>@<version>`);
  let manifest;
  try {
    manifest = await fetchJson(urls.version);
  } catch (thrown) {
    return refuse(REFUSAL.READ, `${spec}: could not read ${urls.version} (${thrown instanceof Error ? thrown.message : thrown})`);
  }
  const integrity = manifest?.dist?.integrity;
  const served = manifest?.dist?.attestations?.url;
  if (served === undefined) return refuse(REFUSAL.NO_ATTESTATION, `${spec}: the registry's dist names no attestations`);
  // The served URL must be exactly the one this spec maps to: a different path or host is a refusal, not a fetch.
  let parsed;
  try {
    parsed = new URL(served);
  } catch {
    return refuse(REFUSAL.READ, `${spec}: dist.attestations.url is not a URL`);
  }
  if (`${parsed.origin}${parsed.pathname}` !== urls.attestation || parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "")
    return refuse(REFUSAL.READ, `${spec}: dist.attestations.url ${JSON.stringify(served)} is not ${urls.attestation}`);
  let document;
  try {
    document = await fetchJson(urls.attestation);
  } catch (thrown) {
    return refuse(REFUSAL.READ, `${spec}: could not read ${urls.attestation} (${thrown instanceof Error ? thrown.message : thrown})`);
  }
  return { ok: true, integrity, document };
}

/**
 * Judge the release and the control in ONE run. Returns { code, lines }: code 0 only when the
 * release binds AND the control binds AND every negative arm is refused for its own reason.
 * `bindingCheck` is injectable so a test can neuter the check and see the run go red; the CLI
 * never passes it.
 */
export async function verify({ releaseSpec, provenSha, fetchJson = fetchRegistryJson, bindingCheck = checkBinding }) {
  const lines = [];
  const fail = (message) => ({ code: 1, lines: [...lines, `::error::${escapeCommand(message)}`] });
  // A release approved a moment ago may not be served yet: tell the operator what to do, for a read or
  // an absent attestation only. A commit, repository or subject refusal is a finding, not a lag.
  const LAG_HINT = " If this version was just approved, re-dispatch in about 30 minutes.";
  const hint = (refusal) => (refusal === REFUSAL.READ || refusal === REFUSAL.NO_ATTESTATION ? LAG_HINT : "");
  if (typeof provenSha !== "string" || !SHA1.test(provenSha))
    return { code: 2, lines: [`::error::${escapeCommand(`the proven SHA ${JSON.stringify(provenSha)} is not 40 lowercase hex`)}`] };
  const match = typeof releaseSpec === "string" ? SPEC.exec(releaseSpec) : null;
  if (!match || match[1] !== RELEASE_PACKAGE || !RELEASE_VERSION.test(match[2]))
    return { code: 2, lines: [`::error::${escapeCommand(`the release spec ${JSON.stringify(releaseSpec)} is not ${RELEASE_PACKAGE}@<${VERSION_FORM}>`)}`] };

  // The release, against the releaser and the proven SHA.
  const release = await readSpec(releaseSpec, fetchJson);
  if (!release.ok) return fail(`${release.problem}; G3 fails a release whose served version carries no readable provenance.${hint(release.refusal)}`);
  const bound = bindingCheck({ document: release.document, expectedRepository: RELEASE_REPOSITORY, expectedCommit: provenSha, spec: releaseSpec, expectedIntegrity: release.integrity });
  if (!bound.ok) return fail(`${releaseSpec} did not bind to ${RELEASE_REPOSITORY}@${provenSha} [${bound.refusal}]: ${bound.problem}.${hint(bound.refusal)}`);
  lines.push(`${releaseSpec}: SLSA provenance binds ${RELEASE_REPOSITORY}@${provenSha}`);

  // The control, against ITS OWN repository and commit, never the releaser's.
  const control = await readSpec(CONTROL.spec, fetchJson);
  if (!control.ok) return fail(`the positive control ${CONTROL.spec} could not be read: ${control.problem}. A checker that cannot see attestations must fail, not pass.`);
  const base = { document: control.document, spec: CONTROL.spec, expectedIntegrity: control.integrity };
  const positive = bindingCheck({ ...base, expectedRepository: CONTROL.repository, expectedCommit: CONTROL.commit });
  if (!positive.ok) return fail(`the positive control ${CONTROL.spec} did not bind to its pinned ${CONTROL.repository}@${CONTROL.commit} [${positive.refusal}]: ${positive.problem}`);

  const wrongSri = (() => {
    const hex = sriToHex(control.integrity) ?? "";
    const flipped = `${hex.startsWith("0") ? "1" : "0"}${hex.slice(1)}`;
    return `sha512-${Buffer.from(flipped, "hex").toString("base64")}`;
  })();
  const arms = [
    ["a wrong commit", { expectedRepository: CONTROL.repository, expectedCommit: WRONG_COMMIT }, REFUSAL.COMMIT],
    ["a wrong repository", { expectedRepository: `${CONTROL.repository}-fork`, expectedCommit: CONTROL.commit }, REFUSAL.REPOSITORY],
    ["a wrong subject digest", { expectedRepository: CONTROL.repository, expectedCommit: CONTROL.commit, expectedIntegrity: wrongSri }, REFUSAL.SUBJECT],
  ];
  for (const [name, change, expected] of arms) {
    const verdict = bindingCheck({ ...base, ...change });
    if (verdict.ok) return fail(`the negative control (${name}) PASSED: the checker cannot refuse it, so G3 is not proven. Refusing the run.`);
    if (verdict.refusal !== expected)
      return fail(`the negative control (${name}) was refused for the wrong reason [${verdict.refusal}, expected ${expected}]: ${verdict.problem}. Refusing the run.`);
  }
  lines.push(`${CONTROL.spec}: positive control bound ${CONTROL.repository}@${CONTROL.commit} and ${arms.length} negative arms were each refused for their own reason`);
  return { code: 0, lines };
}

async function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--spec", "--proven-sha"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || argv.length !== 4 || !flag("spec") || !flag("proven-sha")) {
    console.error("usage: verify-attestation.mjs --spec @opum-ai/core@<version> --proven-sha <40-hex>");
    return 2;
  }
  const { code, lines } = await verify({ releaseSpec: flag("spec"), provenSha: flag("proven-sha") });
  for (const line of lines) (line.startsWith("::error::") ? console.error : console.log)(line);
  return code;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
