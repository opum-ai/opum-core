import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { isMain } from "../scripts/is-main.mjs";
import { assertManifest } from "../scripts/check-package.mjs";
import { RELEASE_VERSION, prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import {
  GRAMMAR,
  checkInputs,
  checkNotStaged,
  checkTarballManifest,
  escapeCommand,
  planRelease,
} from "../scripts/release-plan.mjs";
import { verifyWorkflowProblems } from "./release-verify-scan";
import { workflowProblems, workflowProblemsWithRoute } from "./release-workflow-scan";

/**
 * OCORE-18: the credential job. OCORE-24 PR 2 removed its fail-closed first step once the
 * route-complete test proved every route leg; the job is now the live staging path. Every
 * refusal below is proved beside a clean case in the same test.
 */

const root = join(__dirname, "..");
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore18-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const SHA = "a".repeat(40);
const SHA512 = `sha512-${"A".repeat(86)}==`;
const TAGS_OK = { latest: "0.0.0" };
const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const doc = Bun.YAML.parse(text) as any;
const publish = doc.jobs.publish;

test("the dispatch inputs and upstream outputs are checked for presence and grammar", () => {
  const good = { version: "1.0.1-rc.1", tag: "release-candidate", provenSha: SHA, sha512: SHA512 };
  expect(() => checkInputs(good)).not.toThrow();
  for (const bad of [
    { version: "" }, { version: "1.0.1\nx" }, { version: undefined }, { tag: "next" }, { tag: "" },
    { provenSha: "" }, { provenSha: "a".repeat(39) }, { provenSha: `${SHA}\n` }, { provenSha: "A".repeat(40) },
    { sha512: "" }, { sha512: "sha512-short" }, { sha512: undefined },
  ])
    expect(() => checkInputs({ ...good, ...bad }), JSON.stringify(bad)).toThrow();
});

test("planning refuses a prerelease promotion, a stable rc, an absent prior latest, an unreadable registry and a live version", () => {
  const ok = { status: 200, distTags: TAGS_OK, versions: {} };
  expect(() => planRelease({ version: "1.0.1-rc.1", tag: "release-candidate", ...ok })).not.toThrow();
  expect(() => planRelease({ version: "1.0.1", tag: "latest", ...ok })).not.toThrow();
  expect(() => planRelease({ version: "1.0.1-rc.1", tag: "latest", ...ok })).toThrow("prerelease");
  expect(() => planRelease({ version: "1.0.1", tag: "release-candidate", ...ok })).toThrow("stable");
  // An absent prior latest refuses staging AND promotion.
  for (const [version, tag] of [["1.0.1-rc.1", "release-candidate"], ["1.0.1", "latest"]] as const) {
    expect(() => planRelease({ version, tag, status: 404, distTags: null })).toThrow("no prior latest");
    expect(() => planRelease({ version, tag, status: 200, distTags: {} })).toThrow("no prior latest");
    expect(() => planRelease({ version, tag, status: 200, distTags: { latest: "" } })).toThrow("no prior latest");
    expect(() => planRelease({ version, tag, status: 200, distTags: { "release-candidate": "1.0.1-rc.1" } })).toThrow("no prior latest");
    for (const status of [500, 403, 0, Number.NaN]) expect(() => planRelease({ version, tag, status, distTags: TAGS_OK })).toThrow("registry answered");
    expect(() => planRelease({ version, tag, status: 200, distTags: null })).toThrow("not an object");
    expect(() => planRelease({ version, tag, status: 200, distTags: [] })).toThrow("not an object");
  }
  expect(() => planRelease({ version: "1.0.1-rc.1", tag: "release-candidate", status: 200, distTags: { latest: "0.0.0", "release-candidate": "1.0.1-rc.1" } })).toThrow("already live");
  expect(() => planRelease({ version: "1.0.1", tag: "bogus", ...ok })).toThrow("tag");
  // The version grammar refuses before any registry value is read.
  for (const version of ["", "1.0.1\nx", "1.0.01", "1.0.1-rc.0", undefined, 1])
    expect(() => planRelease({ version: version as any, tag: "latest", ...ok }), String(version)).toThrow("not X.Y.Z");
  // A latest that is not a string refuses as an absent prior latest.
  for (const latest of [1, null, true, ["0.0.0"], { v: "0.0.0" }])
    expect(() => planRelease({ version: "1.0.1", tag: "latest", status: 200, distTags: { latest } }), JSON.stringify(latest)).toThrow("no prior latest");
});

test("the staged skip-check refuses a staged version and an unreadable list, and passes a list without it", () => {
  expect(() => checkNotStaged([], "1.0.1-rc.1")).not.toThrow();
  expect(() => checkNotStaged([{ version: "1.0.1-rc.0", id: "x" }], "1.0.1-rc.1")).not.toThrow();
  expect(() => checkNotStaged([{ version: "1.0.1-rc.1", id: "x" }], "1.0.1-rc.1")).toThrow("ALREADY STAGED");
  for (const unreadable of [null, {}, { staged: [] }, "x", 7, [1], [null], [{ id: "x" }], [{ version: 1 }], [{ version: "1.0.1-rc.1" }, "x"]])
    expect(() => checkNotStaged(unreadable, "1.0.1-rc.1"), JSON.stringify(unreadable)).toThrow();
});

test("the tarball manifest must be the release copy of @opum-ai/core", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = prepareReleaseManifest(dev, "1.0.1-rc.1");
  expect(() => checkTarballManifest(copy, "1.0.1-rc.1")).not.toThrow();
  expect(() => checkTarballManifest(dev, "1.0.1-rc.1")).toThrow(); // dev still carries private
  expect(() => checkTarballManifest(copy, "1.0.1")).toThrow("version");
  expect(() => checkTarballManifest({ ...copy, name: "@opum-ai/other" }, "1.0.1-rc.1")).toThrow("name");
  expect(() => checkTarballManifest(null, "1.0.1")).toThrow();
  // An absent or malformed version must not fall to check-package's DEV branch, which accepts private: true.
  for (const version of [undefined, "", "1.0.1\nx", "1.0.01", 1])
    expect(() => checkTarballManifest(dev, version as any), String(version)).toThrow("not X.Y.Z");
  expect(() => checkTarballManifest(copy, undefined as any)).toThrow("not X.Y.Z");
});

test("an untrusted value cannot start a second workflow command", () => {
  expect(escapeCommand("a\n::error::forged %0A\r")).toBe("a%0A::error::forged %250A%0D");
  expect(escapeCommand("plain")).toBe("plain");
});

test("the CLI proceeds with 0, refuses with 1 and one escaped error line, and prints usage with 2", () => {
  const dir = tmp();
  const write = (name: string, body: unknown) => {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
    return join(dir, name);
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(root, "scripts/release-plan.mjs"), ...args], { encoding: "utf8" });
  const base = ["--version", "1.0.1-rc.1", "--tag", "release-candidate"];
  expect(run("inputs", ...base, "--proven-sha", SHA, "--sha512", SHA512).status).toBe(0);
  const bad = run("inputs", "--version", "1.0.1\n::error::x", "--tag", "latest", "--proven-sha", SHA, "--sha512", SHA512);
  expect(bad.status).toBe(1);
  expect(bad.stderr.trim().split("\n").length).toBe(1);
  expect(run("plan", ...base, "--status", "200", "--packument", write("t.json", { "dist-tags": TAGS_OK, versions: {} })).status).toBe(0);
  expect(run("plan", ...base, "--status", "404").status).toBe(1);
  expect(run("plan", ...base, "--status", "200", "--packument", write("n.json", "not json")).status).toBe(1);
  expect(run("staged", "--version", "1.0.1-rc.1", "--staged", write("s.json", [])).status).toBe(0);
  expect(run("staged", "--version", "1.0.1-rc.1", "--staged", write("s2.json", [{ version: "1.0.1-rc.1" }])).status).toBe(1);
  expect(run("staged", "--version", "1.0.1-rc.1", "--staged", join(dir, "absent.json")).status).toBe(1);
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = write("m.json", prepareReleaseManifest(dev, "1.0.1-rc.1"));
  expect(run("tarball", "--manifest", copy, "--version", "1.0.1-rc.1").status).toBe(0);
  expect(run("tarball", "--manifest", write("d.json", dev), "--version", "1.0.1-rc.1").status).toBe(1);
  // No --version: the DEV manifest, which still says private, must be refused, not accepted.
  expect(run("tarball", "--manifest", write("d2.json", dev)).status).toBe(1);
  expect(run().status).toBe(2);
});

/** Run a publish-job step's script under bash, with an environment. */
function runStep(step: any, env: Record<string, string>) {
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
}

const replaceLast = (source: string, find: string, replace: string) => {
  const at = source.lastIndexOf(find);
  expect(at, find).toBeGreaterThan(-1);
  return source.slice(0, at) + replace + source.slice(at + find.length);
};
const PUBLISH_START = text.indexOf("\n  publish:\n");
const inPublish = (change: (job: string) => string) => text.slice(0, PUBLISH_START) + change(text.slice(PUBLISH_START));
const PUBLISH_CHECKOUT = "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          ref: ${{ needs.gate.outputs.proven_sha }}\n          persist-credentials: false\n";

test("the package job exports the sha512 the publish job compares", () => {
  expect(doc.jobs.package.outputs.tarball_sha512).toBe("${{ steps.pack.outputs.tarball_sha512 }}");
  // OCORE-43: the digest is recorded from the bytes that will be uploaded (the candidate path and
  // the pack path both populate release-out; a single record step writes the output).
  const pack = doc.jobs.package.steps.find((s: any) => s.id === "pack");
  expect(pack.run).toContain('sha512="sha512-$(openssl dgst -sha512');
  expect(pack.run).toContain('echo "tarball_sha512=$sha512" >> "$GITHUB_OUTPUT"');
  expect(publish.env.SHA512).toBe("${{ needs.package.outputs.tarball_sha512 }}");
});

/** A temp working directory that sees the repository's scripts (the steps call `node scripts/...`). */
function workdir() {
  const dir = tmp();
  symlinkSync(join(root, "scripts"), join(dir, "scripts"));
  return dir;
}
const stepNamed = (prefix: string) => {
  const step = publish.steps.find((s: any) => String(s.name ?? "").startsWith(prefix));
  expect(step, prefix).toBeDefined();
  return step;
};
/**
 * What the guard needs from a runner: npm and node resolving into $RUNNER_TOOL_CACHE/node/*, setup-node's
 * exact .npmrc and the config reads. `listBody` is the fake npm's `stage list` behaviour.
 */
const SETUP_NODE_NPMRC = "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false";
function runnerBin(dir: string, listBody: string, nodeBody?: string) {
  const bin = join(dir, "toolcache", "node", "22.0.0", "x64", "bin");
  mkdirSync(bin, { recursive: true });
  const temp = join(dir, "runner-temp");
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, ".npmrc"), SETUP_NODE_NPMRC);
  const realNode = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "npm"), `#!/bin/sh\ncase "$1 $2 $3" in\n  "config get userconfig") echo "$RUNNER_TEMP/.npmrc"; exit 0;;\n  "config get globalconfig") echo "$RUNNER_TEMP/g/etc/npmrc"; exit 0;;\nesac\nif [ "$1 $2" = "prefix -g" ]; then echo "$RUNNER_TEMP/g"; exit 0; fi\n${listBody}\nexit 1\n`);
  chmodSync(join(bin, "npm"), 0o755);
  // A COPY of the host node, never a symlink: a fixture that writes through a symlink to the host binary
  // is how the fleet's node and bun were overwritten (ODOC-692). The preload fixture guard enforces this.
  if (nodeBody === undefined) {
    copyFileSync(realpathSync(realNode), join(bin, "node"), constants.COPYFILE_EXCL);
    chmodSync(join(bin, "node"), 0o755);
  } else {
    writeFileSync(join(bin, "node"), nodeBody);
    chmodSync(join(bin, "node"), 0o755);
  }
  return { bin, env: { PATH: `${bin}:${process.env.PATH ?? ""}`, RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: join(dir, "toolcache"), NPM_CONFIG_USERCONFIG: join(temp, ".npmrc") } };
}
const sha512Of = (bytes: Buffer | string) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** Build dl/ the way download-artifact leaves it: one release tarball holding package/package.json. */
function makeDl(dir: string, { version = "1.0.1-rc.1", manifest, name }: { version?: string; manifest?: Record<string, unknown>; name?: string } = {}) {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  mkdirSync(join(dir, "pkg", "package"), { recursive: true });
  writeFileSync(join(dir, "pkg", "package", "package.json"), JSON.stringify(manifest ?? prepareReleaseManifest(dev, version)));
  mkdirSync(join(dir, "dl"), { recursive: true });
  const tgz = join(dir, "dl", name ?? `opum-ai-core-${version}.tgz`);
  expect(spawnSync("tar", ["-czf", tgz, "-C", join(dir, "pkg"), "package"]).status).toBe(0);
  return { tgz, sha512: sha512Of(readFileSync(tgz)) };
}

test("release mode requires publishConfig to be exactly {access: public}, and the staged check validates its version", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = prepareReleaseManifest(dev, "1.0.1-rc.1");
  expect(() => assertManifest(copy, { release: "1.0.1-rc.1" })).not.toThrow();
  expect(() => assertManifest({ ...copy, publishConfig: { access: "public", registry: "https://evil.example" } }, { release: "1.0.1-rc.1" })).toThrow(/publishConfig/);
  expect(() => assertManifest({ ...copy, publishConfig: { access: "restricted" } }, { release: "1.0.1-rc.1" })).toThrow();
  expect(() => checkNotStaged([], "1.0.1\nx")).toThrow("not X.Y.Z");
  expect(() => checkNotStaged([], "")).toThrow();
  expect(() => checkNotStaged([], "1.0.1")).not.toThrow();
});

test("every gate script still decides when run through a symlinked scripts directory", () => {
  // Through a symlink an unresolved argv[1] never equals the resolved module path, and a
  // script whose main guard compares them exits 0 having decided nothing. Each call below
  // must visibly decide: check-package refuses a missing --release value, smoke-packed
  // prints its verdict, and the four release scripts refuse or print usage.
  const dir = workdir();
  // Real Node, not process.execPath: under `bun test` that is Bun, which resolves argv[1] differently and would hide the defect.
  const node = (...args: string[]) => spawnSync("node", args, { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "" } });
  expect(node("scripts/check-package.mjs", "--release").status).not.toBe(0);
  // smoke-packed resolves the repository from the real path, so it packs and smokes it. It
  // passes with a build and fails without one (CI runs `bun test` before the build), so the
  // assertion is only that it DECIDED: a verdict on stdout or an error on stderr. A script
  // whose guard never fired prints nothing at all and exits 0.
  const smoke = node("scripts/smoke-packed.mjs");
  expect(smoke.stdout.length + smoke.stderr.length).toBeGreaterThan(0);
  expect(node("scripts/release-plan.mjs", "plan", "--version", "1.0.1", "--tag", "latest", "--status", "404").status).toBe(1);
  expect(node("scripts/prove-run.mjs").status).toBe(2);
  expect(node("scripts/prepare-release-manifest.mjs").status).not.toBe(0);
  const fake = join(dir, "no-stage");
  writeFileSync(fake, "#!/bin/sh\nexit 1\n");
  chmodSync(fake, 0o755);
  expect(spawnSync("node", ["scripts/assert-npm-stage.mjs"], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", NPM_BIN: fake } }).status).toBe(1);
});

test("isMain is true through a symlink, false for a different file, an absent argv[1] and a path that cannot be resolved", () => {
  const dir = tmp();
  const real = join(root, "scripts/is-main.mjs");
  const link = join(dir, "link.mjs");
  symlinkSync(real, link);
  const url = pathToFileURL(real).href;
  expect(isMain(url, real)).toBe(true);
  expect(isMain(url, link)).toBe(true); // the symlink case a plain comparison gets wrong
  expect(isMain(url, join(root, "scripts/release-plan.mjs"))).toBe(false);
  expect(isMain(url, undefined)).toBe(false);
  expect(isMain(url, "")).toBe(false);
  expect(isMain(url, join(dir, "absent.mjs"))).toBe(false);
  expect(isMain("file:///does/not/exist.mjs", real)).toBe(false);
});

test("every script's main guard is the one shared helper, not a private comparison", () => {
  for (const name of ["assert-npm-stage", "check-package", "pack-first-publication-stubs", "prepare-release-manifest", "prove-run", "release-plan", "smoke-packed", "verify-attestation"]) {
    const source = readFileSync(join(root, "scripts", `${name}.mjs`), "utf8");
    expect(source, name).toContain("isMain(import.meta.url)");
    expect(source, name).not.toMatch(/realpathSync\(process\.argv/);
  }
});
