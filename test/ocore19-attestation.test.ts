import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CONTROL,
  REFUSAL,
  RELEASE_REPOSITORY,
  checkBinding,
  fetchRegistryJson,
  purlFor,
  readSpec,
  registryUrls,
  sriToHex,
  verify,
} from "../scripts/verify-attestation.mjs";

/**
 * OCORE-19: G3. Each of the four refusals has a red case and a green case, and each red case is
 * asserted by its refusal CODE, so a refusal for the wrong reason cannot pass.
 */

const root = join(__dirname, "..");
const PROVEN = "a".repeat(40);
const SPEC = "@opum-ai/core@1.0.0-rc.1";
const TARBALL = createHash("sha512").update("the tarball").digest();
const INTEGRITY = `sha512-${TARBALL.toString("base64")}`;
// PROVENANCE of the two lore fixtures and LORE_INTEGRITY, recorded 2026-12-10 from the public registry:
//   test/fixtures/lore-0.6.0-version.json       <- https://registry.npmjs.org/@opum-ai%2flore/0.6.0
//   test/fixtures/lore-0.6.0-attestations.json  <- https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2flore@0.6.0
// LORE_INTEGRITY is that version document's dist.integrity. The control's source is opum-ai/lore-cli at
// 59ba30e497f8e98aa6c6be022d9363fd718fb4ee (its statement's resolvedDependencies gitCommit).
const LORE_INTEGRITY = "sha512-oVDyDMBdTd9OfED3LHmwdH9/Z9d/QbGX/5E4HsvgIf/U0IkWGGlxpmDwsjzyfKdrpQI7svj57SrUCO4UHpO+eQ==";
const lore = JSON.parse(readFileSync(join(root, "test/fixtures/lore-0.6.0-attestations.json"), "utf8"));
const loreVersion = JSON.parse(readFileSync(join(root, "test/fixtures/lore-0.6.0-version.json"), "utf8"));

type Statement = Record<string, any>;
function statement(over: Partial<{ type: string; predicateType: string; repository: unknown; commits: string[]; subjects: unknown[] }> = {}): Statement {
  return {
    _type: over.type ?? "https://in-toto.io/Statement/v1",
    predicateType: over.predicateType ?? "https://slsa.dev/provenance/v1",
    subject: over.subjects ?? [{ name: purlFor(SPEC), digest: { sha512: TARBALL.toString("hex") } }],
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { repository: "repository" in over ? over.repository : `https://github.com/${RELEASE_REPOSITORY}` } },
        resolvedDependencies: (over.commits ?? [PROVEN]).map((gitCommit) => ({ uri: "git+x", digest: { gitCommit } })),
      },
    },
  };
}
const entry = (s: Statement, label = "https://slsa.dev/provenance/v1") => ({
  predicateType: label,
  bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(s)).toString("base64") } },
});
const publishEntry = { predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1", bundle: {} };
const doc = (...entries: unknown[]) => ({ attestations: entries });
const bind = (document: unknown, over: Record<string, unknown> = {}) =>
  checkBinding({ document, expectedRepository: RELEASE_REPOSITORY, expectedCommit: PROVEN, spec: SPEC, expectedIntegrity: INTEGRITY, ...over });
const good = doc(publishEntry, entry(statement()));

function expectRefused(verdict: any, refusal: string, message: RegExp) {
  expect(verdict.ok).toBe(false);
  expect(verdict.refusal).toBe(refusal);
  expect(verdict.problem).toMatch(message);
}

test("green: a SLSA v1 attestation from opum-ai/opum-core at the proven SHA, subject equal to the served integrity", () => {
  expect(bind(good)).toEqual({ ok: true });
});

test("refusal 1: no attestation found, in each of its shapes, and never because of another refusal", () => {
  for (const document of [undefined, null, {}, { attestations: "x" }, { attestations: [] }])
    expectRefused(bind(document), REFUSAL.NO_ATTESTATION, /no attestations/);
  expectRefused(bind(doc({ predicateType: "https://slsa.dev/provenance/v1" })), REFUSAL.NO_ATTESTATION, /no bundle\.dsseEnvelope\.payload/);
  const garbage = { predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from("not json").toString("base64") } } };
  expectRefused(bind(doc(garbage)), REFUSAL.NO_ATTESTATION, /not base64-encoded JSON/);
});

test("refusal 2: a predicateType other than SLSA v1, on the entry label, the decoded statement, the statement type, or a duplicate", () => {
  expectRefused(bind(doc(publishEntry)), REFUSAL.PREDICATE_TYPE, /no attestation has predicateType/);
  expectRefused(bind(doc(entry(statement(), "https://slsa.dev/provenance/v0.2"))), REFUSAL.PREDICATE_TYPE, /no attestation has predicateType/);
  // A mislabelled entry: the label says SLSA v1, the statement inside says something else.
  expectRefused(bind(doc(entry(statement({ predicateType: "https://example.com/other/v1" }))), {}), REFUSAL.PREDICATE_TYPE, /decoded statement predicateType/);
  expectRefused(bind(doc(entry(statement({ type: "https://in-toto.io/Statement/v0.1" }))), {}), REFUSAL.PREDICATE_TYPE, /decoded statement _type/);
  expectRefused(bind(doc(entry(statement()), entry(statement()))), REFUSAL.PREDICATE_TYPE, /exactly one/);
});

test("refusal 3: a source repository other than opum-ai/opum-core, by exact equality, so every variant refuses", () => {
  const repo = (repository: unknown) => bind(doc(entry(statement({ repository }))));
  for (const variant of ["https://github.com/opum-ai/lore-cli", `https://github.com/${RELEASE_REPOSITORY}.git`, `https://github.com/${RELEASE_REPOSITORY}/`, "https://github.com/Opum-AI/opum-core", `https://github.com/${RELEASE_REPOSITORY}-fork`, `http://github.com/${RELEASE_REPOSITORY}`, "", 7, undefined, null])
    expectRefused(repo(variant), REFUSAL.REPOSITORY, /repository/);
  expect(repo(`https://github.com/${RELEASE_REPOSITORY}`)).toEqual({ ok: true });
});

test("refusal 4: a source commit other than the proven SHA, with exactly one distinct commit required", () => {
  const commits = (list: string[]) => bind(doc(entry(statement({ commits: list }))));
  expectRefused(commits(["b".repeat(40)]), REFUSAL.COMMIT, /is not the expected/); // e.g. the tag's peeled SHA, not the proven one
  expectRefused(commits([PROVEN.toUpperCase()]), REFUSAL.COMMIT, /is not the expected/);
  expectRefused(commits([]), REFUSAL.COMMIT, /no digest\.gitCommit/);
  expectRefused(commits([PROVEN, "b".repeat(40)]), REFUSAL.COMMIT, /2 distinct gitCommits/);
  expect(commits([PROVEN, PROVEN])).toEqual({ ok: true }); // one DISTINCT commit named twice
  // The comparand is validated: an empty or malformed expectation refuses, never passing undefined === undefined.
  for (const expectedCommit of [undefined, "", "abc", `${PROVEN}\n`])
    expectRefused(bind(good, { expectedCommit }), REFUSAL.EXPECTATION, /expected source commit/);
  for (const expectedRepository of [undefined, "", "no-slash"])
    expectRefused(bind(good, { expectedRepository }), REFUSAL.EXPECTATION, /expected source repository/);
});

test("the subject ties the provenance to the served tarball: purl, digest, count", () => {
  const subjects = (list: unknown[]) => bind(doc(entry(statement({ subjects: list }))));
  const ok = { name: purlFor(SPEC), digest: { sha512: TARBALL.toString("hex") } };
  expectRefused(subjects([{ ...ok, name: purlFor("@opum-ai/core@1.0.0") }]), REFUSAL.SUBJECT, /is not the required/);
  expectRefused(subjects([{ ...ok, digest: { sha512: "0".repeat(128) } }]), REFUSAL.SUBJECT, /is not the served dist\.integrity/);
  expectRefused(subjects([{ ...ok, digest: { sha512: TARBALL.toString("hex").toUpperCase() } }]), REFUSAL.SUBJECT, /128-hex lowercase/);
  expectRefused(subjects([ok, ok]), REFUSAL.SUBJECT, /2 subjects/);
  expectRefused(subjects([]), REFUSAL.SUBJECT, /0 subjects/);
  expectRefused(bind(good, { expectedIntegrity: "sha512-x" }), REFUSAL.EXPECTATION, /dist\.integrity/);
  expectRefused(bind(good, { expectedIntegrity: `${INTEGRITY} ${INTEGRITY}` }), REFUSAL.EXPECTATION, /dist\.integrity/);
  expect(sriToHex(INTEGRITY)).toBe(TARBALL.toString("hex"));
});

test("the control, as the registry served it, binds to ITS OWN pinned repository and commit, and each wrong arm is refused for its own reason", () => {
  const control = (over: Record<string, unknown> = {}) =>
    checkBinding({ document: lore, expectedRepository: CONTROL.repository, expectedCommit: CONTROL.commit, spec: CONTROL.spec, expectedIntegrity: LORE_INTEGRITY, ...over });
  expect(control()).toEqual({ ok: true });
  expectRefused(control({ expectedCommit: "0".repeat(40) }), REFUSAL.COMMIT, /is not the expected/);
  expectRefused(control({ expectedRepository: `${CONTROL.repository}-fork` }), REFUSAL.REPOSITORY, /source repository/);
  expectRefused(control({ expectedRepository: RELEASE_REPOSITORY }), REFUSAL.REPOSITORY, /source repository/); // the control is not the releaser's
  expectRefused(control({ expectedIntegrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` }), REFUSAL.SUBJECT, /served dist\.integrity/);
});

/** A fake registry: the release's version document and attestation, and lore's. */
function registry(over: { releaseDoc?: unknown; releaseIntegrity?: unknown; omitAttestations?: boolean; attestationUrl?: string; loreDoc?: unknown; fail?: string } = {}) {
  const calls: string[] = [];
  const urls = registryUrls(SPEC)!;
  const loreUrls = registryUrls(CONTROL.spec)!;
  const fetchJson = async (url: string) => {
    calls.push(url);
    if (over.fail && url.includes(over.fail)) throw new Error("503 Service Unavailable");
    if (url === urls.version)
      return { dist: { integrity: over.releaseIntegrity ?? INTEGRITY, ...(over.omitAttestations ? {} : { attestations: { url: over.attestationUrl ?? urls.attestation } }) } };
    if (url === urls.attestation) return over.releaseDoc ?? good;
    if (url === loreUrls.version) return { dist: { integrity: LORE_INTEGRITY, attestations: { url: loreUrls.attestation } } };
    if (url === loreUrls.attestation) return over.loreDoc ?? lore;
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchJson, calls };
}
const run = (over: Parameters<typeof registry>[0] = {}, extra: Record<string, unknown> = {}) =>
  verify({ releaseSpec: SPEC, provenSha: PROVEN, fetchJson: registry(over).fetchJson, ...extra });

test("the whole run: green with the release and the control, and every red names the right refusal", async () => {
  const ok = await run();
  expect(ok.code).toBe(0);
  expect(ok.lines.join("\n")).toContain(`binds ${RELEASE_REPOSITORY}@${PROVEN}`);
  expect(ok.lines.join("\n")).toContain("3 negative arms were each refused");
  // The release is bound to the PROVEN SHA: the same registry judged against another SHA refuses.
  const other = await verify({ releaseSpec: SPEC, provenSha: "c".repeat(40), fetchJson: registry().fetchJson });
  expect(other.code).toBe(1);
  expect(other.lines.join("\n")).toMatch(/\[commit\].*is not the expected/);
  const wrongRepo = await run({ releaseDoc: doc(entry(statement({ repository: "https://github.com/opum-ai/lore-cli" }))) });
  expect(wrongRepo.lines.join("\n")).toMatch(/\[repository\]/);
  const noAtt = await run({ omitAttestations: true });
  expect(noAtt.code).toBe(1);
  expect(noAtt.lines.join("\n")).toMatch(/names no attestations/);
  expect((await run({ releaseDoc: doc(publishEntry) })).lines.join("\n")).toMatch(/\[predicate-type\]/);
  // The re-dispatch hint rides on a read failure or an absent attestation, and on no other refusal.
  const HINT = "re-dispatch in about 30 minutes";
  expect(noAtt.lines.join("\n")).toContain(HINT);
  expect((await run({ releaseDoc: doc() })).lines.join("\n")).toContain(HINT); // [no-attestation] from the document
  expect((await run({ fail: "attestations" })).lines.join("\n")).toContain(HINT); // [read]
  for (const [name, over] of [
    ["commit", {}],
    ["repository", { releaseDoc: doc(entry(statement({ repository: "https://github.com/opum-ai/lore-cli" }))) }],
    ["subject", { releaseIntegrity: `sha512-${Buffer.alloc(64, 2).toString("base64")}` }],
    ["predicate-type", { releaseDoc: doc(publishEntry) }],
  ] as const) {
    const result = name === "commit" ? await verify({ releaseSpec: SPEC, provenSha: "c".repeat(40), fetchJson: registry().fetchJson }) : await run(over as any);
    expect(result.code, name).toBe(1);
    expect(result.lines.join("\n"), name).not.toContain(HINT);
  }
  expect((await run({ releaseIntegrity: `sha512-${Buffer.alloc(64, 2).toString("base64")}` })).lines.join("\n")).toMatch(/\[subject\]/);
  // An unreadable registry is a refusal, never a pass; so is an unreadable control.
  const unreadable = await run({ fail: "attestations" });
  expect(unreadable.code).toBe(1);
  expect(unreadable.lines.join("\n")).toMatch(/could not read https:\/\/registry\.npmjs\.org\/-\/npm\/v1\/attestations\/.*503 Service Unavailable/);
  const noControl = await run({ fail: "lore" });
  expect(noControl.code).toBe(1);
  expect(noControl.lines.join("\n")).toMatch(/positive control .* could not be read/);
});

test("the control is judged against its own pin: a control document naming another commit fails the run", async () => {
  const tampered = JSON.parse(JSON.stringify(lore));
  const slsa = tampered.attestations.find((a: any) => a.predicateType === "https://slsa.dev/provenance/v1");
  const st = JSON.parse(Buffer.from(slsa.bundle.dsseEnvelope.payload, "base64").toString());
  st.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = "d".repeat(40);
  slsa.bundle.dsseEnvelope.payload = Buffer.from(JSON.stringify(st)).toString("base64");
  const result = await run({ loreDoc: tampered });
  expect(result.code).toBe(1);
  expect(result.lines.join("\n")).toMatch(/positive control .* did not bind to its pinned .*\[commit\]/);
});

test("a checker that cannot refuse cannot go green: a neutered check fails the negative controls, and a wrong-reason refusal is refused", async () => {
  const neutered = await run({}, { bindingCheck: () => ({ ok: true }) });
  expect(neutered.code).toBe(1);
  expect(neutered.lines.join("\n")).toMatch(/negative control \(a wrong commit\) PASSED/);
  // Mutate the CHECK per compare: a check that skips one compare answers ok for exactly the
  // control arm that compare exists to refuse, and the run must go red naming that arm.
  const skipping = (code: string) => (input: any) => {
    const verdict = checkBinding(input) as any;
    return !verdict.ok && verdict.refusal === code && input.spec === CONTROL.spec ? { ok: true } : verdict;
  };
  for (const [code, arm] of [[REFUSAL.COMMIT, "a wrong commit"], [REFUSAL.REPOSITORY, "a wrong repository"], [REFUSAL.SUBJECT, "a wrong subject digest"]] as const) {
    const result = await run({}, { bindingCheck: skipping(code) });
    expect(result.code, code).toBe(1);
    expect(result.lines.join("\n"), code).toContain(`negative control (${arm}) PASSED`);
  }
  const wrongReason = await run({}, { bindingCheck: (input: any) => (input.expectedCommit === "0".repeat(40) ? { ok: false, refusal: REFUSAL.REPOSITORY, problem: "x" } : checkBinding(input)) });
  expect(wrongReason.code).toBe(1);
  expect(wrongReason.lines.join("\n")).toMatch(/wrong reason \[repository, expected commit\]/);
});

test("a bad proven SHA or release spec is a usage refusal (2), and the release set is exactly @opum-ai/core", async () => {
  for (const provenSha of [undefined, "", "abc", `${PROVEN}\n`, PROVEN.toUpperCase()])
    expect((await verify({ releaseSpec: SPEC, provenSha, fetchJson: registry().fetchJson })).code, String(provenSha)).toBe(2);
  for (const releaseSpec of [undefined, "", CONTROL.spec, "@opum-ai/core@0.0.0", "@opum-ai/core@1.0.1", "@opum-ai/core", "@opum-ai/core@1.0.0\n::error::x", "@opum-ai/quest@1.0.0"])
    expect((await verify({ releaseSpec, provenSha: PROVEN, fetchJson: registry().fetchJson })).code, String(releaseSpec)).toBe(2);
});

test("registry reads: only the pinned URLs are fetched, and a served attestation URL anywhere else is refused unfetched", async () => {
  const urls = registryUrls(SPEC)!;
  expect(urls.version).toBe("https://registry.npmjs.org/@opum-ai%2fcore/1.0.0-rc.1");
  expect(urls.attestation).toBe("https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2fcore@1.0.0-rc.1");
  expect(registryUrls("not a spec")).toBeNull();
  for (const bad of [
    "http://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2fcore@1.0.0-rc.1",
    "https://evil.example/-/npm/v1/attestations/@opum-ai%2fcore@1.0.0-rc.1",
    "https://user:pw@registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2fcore@1.0.0-rc.1",
    "https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2fquest@1.0.0",
    `${urls.attestation}?x=1`,
    `${urls.attestation}#x`,
    "https://registry.npmjs.org:444/-/npm/v1/attestations/@opum-ai%2fcore@1.0.0-rc.1",
    "not a url",
  ]) {
    const reg = registry({ attestationUrl: bad });
    const read = await readSpec(SPEC, reg.fetchJson);
    expect(read.ok, bad).toBe(false);
    expect(reg.calls, bad).toEqual([urls.version]); // the version document was read; the bad URL never was
  }
  const reg = registry();
  expect((await readSpec(SPEC, reg.fetchJson)).ok).toBe(true);
  expect(reg.calls).toEqual([urls.version, urls.attestation]);
});

test("every registry read refuses a redirect, and no environment variable can redefine the host", async () => {
  const real = globalThis.fetch;
  const seen: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    seen.push([String(url), init]);
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    await fetchRegistryJson("https://registry.npmjs.org/x");
  } finally {
    globalThis.fetch = real;
  }
  expect(seen[0][1].redirect).toBe("error");
  globalThis.fetch = (async () => new Response("no", { status: 404, statusText: "Not Found" })) as any;
  try {
    await expect(fetchRegistryJson("https://registry.npmjs.org/x")).rejects.toThrow("404");
  } finally {
    globalThis.fetch = real;
  }
  const source = readFileSync(join(root, "scripts/verify-attestation.mjs"), "utf8");
  expect(source).not.toMatch(/process\.env|npm_config|--registry/);
  expect(source.match(/redirect: "error"/g)?.length).toBe(1); // the one read helper every fetch goes through
  expect(source.match(/\bfetch\(/g)?.length).toBe(1);
});

test("the CLI takes exactly --spec and --proven-sha: any other flag, a missing value or a bad value is usage (2), and there is no opt-out", () => {
  const cli = (...args: string[]) => spawnSync("node", [join(root, "scripts/verify-attestation.mjs"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  expect(cli().status).toBe(2);
  expect(cli("--spec", SPEC).status).toBe(2);
  expect(cli("--spec", SPEC, "--proven-sha", PROVEN, "--skip", "true").status).toBe(2);
  expect(cli("--spec", SPEC, "--proven-sha", PROVEN, "--source-repo", "x/y").status).toBe(2);
  expect(cli("--spec", SPEC, "--proven-sha", "abc").status).toBe(2);
  expect(cli("--spec", "@opum-ai/lore@0.6.0", "--proven-sha", PROVEN).status).toBe(2);
  const bad = cli("--spec", SPEC, "--proven-sha", "abc");
  expect(bad.stderr).toContain("::error::");
});

test("the REAL lore version document, as the registry served it, reads through readSpec and binds to the control's pin", async () => {
  const urls = registryUrls(CONTROL.spec)!;
  // The recorded document's own served URL is exactly the one the spec maps to (lowercase %2f).
  expect(loreVersion.dist.attestations.url).toBe(urls.attestation);
  expect(loreVersion.dist.integrity).toBe(LORE_INTEGRITY);
  const calls: string[] = [];
  const fetchJson = async (url: string) => {
    calls.push(url);
    if (url === urls.version) return loreVersion;
    if (url === urls.attestation) return lore;
    throw new Error(`unexpected fetch ${url}`);
  };
  const read: any = await readSpec(CONTROL.spec, fetchJson);
  expect(read.ok).toBe(true);
  expect(calls).toEqual([urls.version, urls.attestation]);
  expect(checkBinding({ document: read.document, expectedRepository: CONTROL.repository, expectedCommit: CONTROL.commit, spec: CONTROL.spec, expectedIntegrity: read.integrity })).toEqual({ ok: true });
});
