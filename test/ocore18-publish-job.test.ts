import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
 * OCORE-18: the credential job. It lands FAIL-CLOSED (its first step refuses
 * every run) until OCORE-19 and OCORE-20 are on the route. Every refusal below
 * is proved beside a clean case in the same test.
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
  const good = { version: "1.0.0-rc.1", tag: "release-candidate", provenSha: SHA, sha512: SHA512 };
  expect(() => checkInputs(good)).not.toThrow();
  for (const bad of [
    { version: "" }, { version: "1.0.0\nx" }, { version: undefined }, { tag: "next" }, { tag: "" },
    { provenSha: "" }, { provenSha: "a".repeat(39) }, { provenSha: `${SHA}\n` }, { provenSha: "A".repeat(40) },
    { sha512: "" }, { sha512: "sha512-short" }, { sha512: undefined },
  ])
    expect(() => checkInputs({ ...good, ...bad }), JSON.stringify(bad)).toThrow();
});

test("planning refuses a prerelease promotion, a stable rc, an absent prior latest, an unreadable registry and a live version", () => {
  const ok = { status: 200, distTags: TAGS_OK };
  expect(() => planRelease({ version: "1.0.0-rc.1", tag: "release-candidate", ...ok })).not.toThrow();
  expect(() => planRelease({ version: "1.0.0", tag: "latest", ...ok })).not.toThrow();
  expect(() => planRelease({ version: "1.0.0-rc.1", tag: "latest", ...ok })).toThrow("prerelease");
  expect(() => planRelease({ version: "1.0.0", tag: "release-candidate", ...ok })).toThrow("stable");
  // An absent prior latest refuses staging AND promotion.
  for (const [version, tag] of [["1.0.0-rc.1", "release-candidate"], ["1.0.0", "latest"]] as const) {
    expect(() => planRelease({ version, tag, status: 404, distTags: null })).toThrow("no prior latest");
    expect(() => planRelease({ version, tag, status: 200, distTags: {} })).toThrow("no prior latest");
    expect(() => planRelease({ version, tag, status: 200, distTags: { latest: "" } })).toThrow("no prior latest");
    expect(() => planRelease({ version, tag, status: 200, distTags: { "release-candidate": "1.0.0-rc.1" } })).toThrow("no prior latest");
    for (const status of [500, 403, 0, Number.NaN]) expect(() => planRelease({ version, tag, status, distTags: TAGS_OK })).toThrow("registry answered");
    expect(() => planRelease({ version, tag, status: 200, distTags: null })).toThrow("not an object");
    expect(() => planRelease({ version, tag, status: 200, distTags: [] })).toThrow("not an object");
  }
  expect(() => planRelease({ version: "1.0.0-rc.1", tag: "release-candidate", status: 200, distTags: { latest: "0.0.0", "release-candidate": "1.0.0-rc.1" } })).toThrow("already live");
  expect(() => planRelease({ version: "1.0.0", tag: "bogus", ...ok })).toThrow("tag");
  // The version grammar refuses before any registry value is read.
  for (const version of ["", "1.0.0\nx", "2.0.0", "1.0.0-rc.0", undefined, 1])
    expect(() => planRelease({ version: version as any, tag: "latest", ...ok }), String(version)).toThrow("not 1.0.0");
  // A latest that is not a string refuses as an absent prior latest.
  for (const latest of [1, null, true, ["0.0.0"], { v: "0.0.0" }])
    expect(() => planRelease({ version: "1.0.0", tag: "latest", status: 200, distTags: { latest } }), JSON.stringify(latest)).toThrow("no prior latest");
});

test("the staged skip-check refuses a staged version and an unreadable list, and passes a list without it", () => {
  expect(() => checkNotStaged([], "1.0.0-rc.1")).not.toThrow();
  expect(() => checkNotStaged([{ version: "1.0.0-rc.0", id: "x" }], "1.0.0-rc.1")).not.toThrow();
  expect(() => checkNotStaged([{ version: "1.0.0-rc.1", id: "x" }], "1.0.0-rc.1")).toThrow("ALREADY STAGED");
  for (const unreadable of [null, {}, { staged: [] }, "x", 7, [1], [null], [{ id: "x" }], [{ version: 1 }], [{ version: "1.0.0-rc.1" }, "x"]])
    expect(() => checkNotStaged(unreadable, "1.0.0-rc.1"), JSON.stringify(unreadable)).toThrow();
});

test("the tarball manifest must be the release copy of @opum-ai/core", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = prepareReleaseManifest(dev, "1.0.0-rc.1");
  expect(() => checkTarballManifest(copy, "1.0.0-rc.1")).not.toThrow();
  expect(() => checkTarballManifest(dev, "1.0.0-rc.1")).toThrow(); // dev still carries private
  expect(() => checkTarballManifest(copy, "1.0.0")).toThrow("version");
  expect(() => checkTarballManifest({ ...copy, name: "@opum-ai/other" }, "1.0.0-rc.1")).toThrow("name");
  expect(() => checkTarballManifest(null, "1.0.0")).toThrow();
  // An absent or malformed version must not fall to check-package's DEV branch, which accepts private: true.
  for (const version of [undefined, "", "1.0.0\nx", "0.0.0", 1])
    expect(() => checkTarballManifest(dev, version as any), String(version)).toThrow("not 1.0.0");
  expect(() => checkTarballManifest(copy, undefined as any)).toThrow("not 1.0.0");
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
  const base = ["--version", "1.0.0-rc.1", "--tag", "release-candidate"];
  expect(run("inputs", ...base, "--proven-sha", SHA, "--sha512", SHA512).status).toBe(0);
  const bad = run("inputs", "--version", "1.0.0\n::error::x", "--tag", "latest", "--proven-sha", SHA, "--sha512", SHA512);
  expect(bad.status).toBe(1);
  expect(bad.stderr.trim().split("\n").length).toBe(1);
  expect(run("plan", ...base, "--status", "200", "--dist-tags", write("t.json", TAGS_OK)).status).toBe(0);
  expect(run("plan", ...base, "--status", "404").status).toBe(1);
  expect(run("plan", ...base, "--status", "200", "--dist-tags", write("n.json", "not json")).status).toBe(1);
  expect(run("staged", "--version", "1.0.0-rc.1", "--staged", write("s.json", [])).status).toBe(0);
  expect(run("staged", "--version", "1.0.0-rc.1", "--staged", write("s2.json", [{ version: "1.0.0-rc.1" }])).status).toBe(1);
  expect(run("staged", "--version", "1.0.0-rc.1", "--staged", join(dir, "absent.json")).status).toBe(1);
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = write("m.json", prepareReleaseManifest(dev, "1.0.0-rc.1"));
  expect(run("tarball", "--manifest", copy, "--version", "1.0.0-rc.1").status).toBe(0);
  expect(run("tarball", "--manifest", write("d.json", dev), "--version", "1.0.0-rc.1").status).toBe(1);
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

test("the first step refuses every run, for real", () => {
  const refusal = runStep(publish.steps[0], { VERSION: "1.0.0-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512 });
  expect(refusal.status).toBe(1);
  expect(refusal.stdout).toContain("::error::the credential job is closed");
});

test("the bash re-check of the upstream outputs accepts good values and refuses empty, malformed and newline-smuggled ones", () => {
  const step = publish.steps[1];
  expect(step.run).toContain("proven_sha");
  const good = { VERSION: "1.0.0-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512 };
  expect(runStep(step, good).status).toBe(0);
  expect(runStep(step, { ...good, VERSION: "1.0.0", TAG: "latest" }).status).toBe(0);
  for (const bad of [
    { PROVEN: "" }, { PROVEN: "a".repeat(39) }, { PROVEN: `${SHA}\nx` }, { PROVEN: `${SHA}\n` },
    { SHA512: "" }, { SHA512: "sha512-x" }, { SHA512: `${SHA512}\nx` },
    { VERSION: "" }, { VERSION: "1.0.0\nx" }, { VERSION: "1.0.0-rc.0" },
    { TAG: "" }, { TAG: "stable" }, { TAG: "latest\nx" },
  ])
    expect(runStep(step, { ...good, ...bad }).status, JSON.stringify(bad)).toBe(1);
  // The hostile value yields one escaped line, not a second command.
  const hostile = runStep(step, { ...good, VERSION: "x\n::error::forged" });
  expect(hostile.stdout.split("\n").filter((l) => l !== "").length).toBe(1);
});

test("the bash grammar literals equal the script's", () => {
  const run = publish.steps[1].run as string;
  expect(run).toContain(`[[ $PROVEN =~ ${GRAMMAR.sha1} ]]`);
  expect(run).toContain(`[[ $SHA512 =~ ${GRAMMAR.sha512} ]]`);
  expect(run).toContain(`[[ $VERSION =~ ${RELEASE_VERSION.source} ]]`);
});

const replaceLast = (source: string, find: string, replace: string) => {
  const at = source.lastIndexOf(find);
  expect(at, find).toBeGreaterThan(-1);
  return source.slice(0, at) + replace + source.slice(at + find.length);
};
const PUBLISH_START = text.indexOf("\n  publish:\n");
const inPublish = (change: (job: string) => string) => text.slice(0, PUBLISH_START) + change(text.slice(PUBLISH_START));
const REFUSAL = /      - name: Refuse every release until[\s\S]*?exit 1\n/;
const PUBLISH_CHECKOUT = "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          ref: ${{ needs.gate.outputs.proven_sha }}\n          persist-credentials: false\n";

test("the publish job is clean armed and, with the refusal removed, clean unarmed given a clean route; the armed scan refuses the removal", () => {
  expect(workflowProblems(text)).toEqual([]);
  const removed = text.replace(REFUSAL, "");
  expect(removed).not.toBe(text);
  const verifyText = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
  expect(verifyWorkflowProblems(verifyText)).toEqual([]);
  // The real scan reads release-verify.yml from disk itself and is armed: removing step 0 is refused.
  expect(workflowProblems(removed).join("\n")).toMatch(/first step/);
  // A supplied "route" or "armed" option is not an option: it changes nothing.
  expect((workflowProblems as (...args: unknown[]) => string[])(removed, { route: [], armed: false }).join("\n")).toMatch(/first step/);
  // Unarmed (what OCORE-20b2b flips) with a clean route text is accepted; a bad route TEXT turns it red.
  expect(workflowProblemsWithRoute(removed, verifyText, { armed: false })).toEqual([]);
  const softG3 = workflowProblemsWithRoute(removed, verifyText.replace('--proven-sha "$PROVEN"', '--proven-sha "$PROVEN" --skip'), { armed: false });
  expect(softG3.join("\n")).toMatch(/release-verify\.yml: the G3 step is not byte for byte/);
  const noPeel = workflowProblemsWithRoute(removed, verifyText.replace('test "$(git rev-parse "refs/tags/v$VERSION^{commit}")" = "$PROVEN" || ', ""), { armed: false });
  expect(noPeel.join("\n")).toMatch(/release-verify\.yml: the finalize tag step is not byte for byte/);
  const noFinalize = workflowProblemsWithRoute(removed, verifyText.slice(0, verifyText.indexOf("\n  finalize:\n")) + "\n", { armed: false });
  expect(noFinalize.join("\n")).toMatch(/release-verify\.yml: .*(no finalize|job names are)/);
});

test("each publish-job rule goes red when its line is mutated", () => {
  const mutations: Array<[string, string, RegExp]> = [
    ["a checkout above the refusal", inPublish((j) => j.replace(REFUSAL, (m) => PUBLISH_CHECKOUT + m)), /first step/],
    ["a setup above the refusal", inPublish((j) => j.replace(REFUSAL, (m) => "      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0\n" + m)), /first step/],
    ["the refusal without exit 1", inPublish((j) => j.replace("          exit 1\n      - name: Re-check", "          true\n      - name: Re-check")), /first step/],
    ["id-token on the package job", text.replace("    permissions:\n      contents: read\n    outputs:", "    permissions:\n      contents: read\n      id-token: write\n    outputs:"), /package.*id-token|permission id-token/],
    ["no id-token on the publish job", inPublish((j) => j.replace("      id-token: write\n", "")), /lacks id-token/],
    ["the environment removed", inPublish((j) => j.replace("    environment: npm-release\n", "")), /npm-release environment/],
    ["another secret in the publish job", inPublish((j) => j.replace("secrets.NPM_STAGE_TOKEN", "secrets.NPM_TOKEN")), /outside NODE_AUTH_TOKEN/],
    ["a token variable in the package job", text.replace("          PROVEN: ${{ needs.gate.outputs.proven_sha }}\n        run: |\n          mkdir release-out", "          PROVEN: ${{ needs.gate.outputs.proven_sha }}\n          NODE_AUTH_TOKEN: x\n        run: |\n          mkdir release-out"), /npm token/],
    ["a cancellable concurrency", inPublish((j) => j.replace("cancel-in-progress: false", "cancel-in-progress: true")), /concurrency/],
    ["no concurrency", inPublish((j) => j.replace("    concurrency:\n      group: release-publish\n      cancel-in-progress: false\n", "")), /concurrency/],
    ["an always() condition", inPublish((j) => j.replace("      - name: Plan against", "      - if: always()\n        name: Plan against")), /status-function|has an if/],
    ["needs without package", inPublish((j) => j.replace("needs: [gate, package]", "needs: gate")), /does not need/],
    ["an unpinned download-artifact", inPublish((j) => j.replace(/actions\/download-artifact@[0-9a-f]{40}/, "actions/download-artifact@v4")), /not pinned/],
    ["a rebuild in the publish job", inPublish((j) => j.replace("run: node scripts/assert-npm-stage.mjs", "run: bun run build")), /rebuilds/],
    ["the checkout away from proven_sha", inPublish((j) => j.replace(PUBLISH_CHECKOUT, PUBLISH_CHECKOUT.replace("needs.gate.outputs.proven_sha", "github.sha"))), /not at the gate/],
    ["HEAD compared against another value", inPublish((j) => replaceLast(j, '= "$PROVEN"', '= "x"')), /HEAD == \$PROVEN/],
    ["no output re-check", inPublish((j) => j.replace(/      - name: Re-check the gate[\s\S]*?\n(?=      - uses: actions\/checkout)/, "")), /re-check|checkout/],
    ["G2 after the download", inPublish((j) => j.replace("run: node scripts/assert-npm-stage.mjs", "run: true").replace("          npm stage list", "          node scripts/assert-npm-stage.mjs\n          npm stage list")), /before the artifact download/],
    ["no sha512 verification", inPublish((j) => j.replace("openssl dgst -sha512", "openssl dgst -sha256")), /sha512 is not verified/],
    ["no registry plan", inPublish((j) => j.replace("release-plan.mjs plan", "true")), /registry plan/],
    ["no skip-check", inPublish((j) => j.replace("release-plan.mjs staged", "true")), /skip-check/],
    ["no provenance flag", inPublish((j) => j.replace("--provenance ", "")), /flags/],
    ["staging a rebuilt tarball", inPublish((j) => j.replace('"./dl/opum-ai-core-${VERSION}.tgz"', '"./release-out/x.tgz"')), /downloaded tarball/],
    ["the stage token in the publish job env", inPublish((j) => j.replace("      VERSION: ${{ inputs.version }}", "      VERSION: ${{ inputs.version }}\n      NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}")), /job env/],
    ["the stage token on the plan step", inPublish((j) => j.replace("      - name: Plan against the registry (refuse an absent prior latest, a wrong tag, a live version)\n        shell: bash\n", "      - name: Plan against the registry (refuse an absent prior latest, a wrong tag, a live version)\n        shell: bash\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n")), /outside NODE_AUTH_TOKEN|expected exactly 2/],
    ["the stage token on setup-node", inPublish((j) => j.replace("          registry-url: https://registry.npmjs.org\n", "          registry-url: https://registry.npmjs.org\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n")), /outside NODE_AUTH_TOKEN|expected exactly 2/],
    ["a secret in download-artifact with", inPublish((j) => j.replace("          path: dl\n", "          path: dl\n          github-token: ${{ secrets.NPM_STAGE_TOKEN }}\n")), /outside NODE_AUTH_TOKEN|expected exactly 2/],
    ["a workflow-level env secret", text.replace("\njobs:\n", "\nenv:\n  X: ${{ secrets.NPM_STAGE_TOKEN }}\n\njobs:\n"), /outside the publish job/],
    ["continue-on-error on the refusal", inPublish((j) => j.replace("      - name: Refuse every release until G3 and the finalize peel are on the route\n        shell: bash\n", "      - name: Refuse every release until G3 and the finalize peel are on the route\n        shell: bash\n        continue-on-error: true\n")), /continue-on-error/],
    ["continue-on-error on the verify step", inPublish((j) => j.replace("        shell: bash\n        run: |\n          node scripts/release-plan.mjs inputs", "        shell: bash\n        continue-on-error: true\n        run: |\n          node scripts/release-plan.mjs inputs")), /continue-on-error/],
    ["continue-on-error on the job", inPublish((j) => j.replace("    timeout-minutes: 20\n", "    timeout-minutes: 20\n    continue-on-error: true\n")), /continue-on-error/],
    ["a softened refusal", inPublish((j) => j.replace("          exit 1\n      - name: Re-check", "          exit 1 # x\n      - name: Re-check")), /first step/],
    ["an expression interpolated into run", inPublish((j) => j.replace('test "$(git rev-parse HEAD)" = "$PROVEN"', 'test "$(git rev-parse HEAD)" = "${{ needs.gate.outputs.proven_sha }}"')), /interpolates an expression/],
    ["a container carrying a token in its env", inPublish((j) => j.replace("    permissions:\n      contents: read\n      id-token: write\n", "    permissions:\n      contents: read\n      id-token: write\n    container:\n      image: node:22\n      env:\n        T: ${{ secrets.NPM_STAGE_TOKEN }}\n")), /allowlist/],
    ["a services entry", inPublish((j) => j.replace("    permissions:\n      contents: read\n      id-token: write\n", "    permissions:\n      contents: read\n      id-token: write\n    services:\n      s:\n        image: x\n")), /allowlist: services/],
    ["a job outputs block", inPublish((j) => j.replace("    permissions:\n      contents: read\n      id-token: write\n", "    permissions:\n      contents: read\n      id-token: write\n    outputs:\n      o: ${{ steps.x.outputs.y }}\n")), /allowlist: outputs/],
    ["an upper-case SECRETS context in the publish env", inPublish((j) => j.replace("      VERSION: ${{ inputs.version }}", "      VERSION: ${{ inputs.version }}\n      T: ${{ SECRETS.NPM_STAGE_TOKEN }}")), /job env/],
    ["a mixed-case Secrets context outside the publish job", text.replace("\njobs:\n", "\nenv:\n  X: ${{ Secrets.NPM_STAGE_TOKEN }}\n\njobs:\n"), /outside the publish job/],
    ["GITHUB_ENV written in the publish job", inPublish((j) => j.replace("        run: npm install -g npm@12.2.3 --ignore-scripts", '        run: echo "X=1" >> "$GITHUB_ENV"\n      - name: x\n        shell: bash\n        run: npm install -g npm@12.2.3 --ignore-scripts')), /GITHUB_ENV/],
    ["GITHUB_PATH written in the publish job", inPublish((j) => j.replace("run: node scripts/assert-npm-stage.mjs", 'run: echo "/x" >> "$GITHUB_PATH"')), /GITHUB_PATH/],
    ["NODE_OPTIONS in the publish job", inPublish((j) => j.replace("      TAG: ${{ inputs.tag }}", "      TAG: ${{ inputs.tag }}\n      NODE_OPTIONS: --require ./x.js")), /NODE_OPTIONS/],
    ["a step between the token step and the stage", inPublish((j) => j.replace("      - name: Stage the tarball with provenance", "      - name: x\n        shell: bash\n        run: true\n      - name: Stage the tarball with provenance")), /directly before/],
    ["a second npm stage publish inside the last step", inPublish((j) => replaceLast(j, "--tag \"$TAG\"", "--tag \"$TAG\"\n          npm stage publish ./x.tgz")), /appears 2 times/],
    ["a second npm stage publish in an earlier step", inPublish((j) => j.replace("run: node scripts/assert-npm-stage.mjs", "run: npm stage publish ./x.tgz")), /appears 2 times/],
    ["a custom runner label on publish", inPublish((j) => j.replace("runs-on: ubuntu-latest", "runs-on: my-box")), /runs-on/],
    ["a runner group on publish", inPublish((j) => j.replace("runs-on: ubuntu-latest", "runs-on:\n      group: x")), /runs-on/],
    ["an expression runner on publish", inPublish((j) => j.replace("runs-on: ubuntu-latest", "runs-on: ${{ inputs.version }}")), /runs-on/],
    ["a custom runner label on the gate", text.replace("runs-on: ubuntu-latest", "runs-on: my-box"), /runs-on/],
    ["BASH_ENV in a publish step env", inPublish((j) => j.replace("        run: node scripts/assert-npm-stage.mjs", "        env:\n          BASH_ENV: ./x.sh\n        run: node scripts/assert-npm-stage.mjs")), /BASH_ENV/],
    ["BASH_ENV in the publish job env", inPublish((j) => j.replace("      TAG: ${{ inputs.tag }}", "      TAG: ${{ inputs.tag }}\n      BASH_ENV: ./x.sh")), /BASH_ENV/],
    ["BASH_ENV in the gate", text.replace("          SHA: ${{ github.sha }}\n", "          SHA: ${{ github.sha }}\n          BASH_ENV: ./x.sh\n"), /BASH_ENV/],
    ["NODE_OPTIONS in the package job", text.replace("          VERSION: ${{ inputs.version }}\n        run: node scripts/prepare", "          VERSION: ${{ inputs.version }}\n          NODE_OPTIONS: --require ./x.js\n        run: node scripts/prepare"), /NODE_OPTIONS/],
    ["GITHUB_ENV written in the gate", text.replace("grep -E '^(run_id|proven_sha)=' proof.txt >> \"$GITHUB_OUTPUT\"", "echo X=1 >> \"$GITHUB_ENV\""), /GITHUB_ENV/],
    ["GITHUB_PATH written in the package job", text.replace("run: node scripts/prepare-release-manifest.mjs \"$VERSION\"", "run: echo /x >> \"$GITHUB_PATH\""), /GITHUB_PATH/],
    ["a workflow-level env", text.replace("\njobs:\n", "\nenv:\n  X: y\n\njobs:\n"), /workflow-level env/],
    ["workflow-level defaults", text.replace("\njobs:\n", "\ndefaults:\n  run:\n    shell: bash\n\njobs:\n"), /workflow-level defaults/],
    ["an extra publish job env key", inPublish((j) => j.replace("      TAG: ${{ inputs.tag }}", "      TAG: ${{ inputs.tag }}\n      npm_config_userconfig: ./x")), /env keys are not exactly/],
    ["a missing publish job env key", inPublish((j) => j.replace("      TAG: ${{ inputs.tag }}\n", "")), /env keys are not exactly/],
    ["an extra env key on the token step", inPublish((j) => j.replace("          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n        run: |\n          for name", "          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n          HTTPS_PROXY: http://x\n        run: |\n          for name")), /outside the exact allowlist/],
    ["an env on an ordinary publish step", inPublish((j) => j.replace("        run: npm install -g npm@12.2.3 --ignore-scripts", "        env:\n          NPM_CONFIG_USERCONFIG: ./x\n        run: npm install -g npm@12.2.3 --ignore-scripts")), /outside the exact allowlist/],
    ["a working-directory in publish", inPublish((j) => j.replace("        run: node scripts/assert-npm-stage.mjs", "        working-directory: dl\n        run: node scripts/assert-npm-stage.mjs")), /working-directory/],
    ["another pinned action in publish", inPublish((j) => j.replace("      - name: Install the exact npm pin", "      - uses: actions/cache@" + "b".repeat(40) + "\n      - name: Install the exact npm pin")), /uses allowlist/],
    ["an allowed action at another SHA in publish", inPublish((j) => j.replace(/actions\/download-artifact@[0-9a-f]{40}/, "actions/download-artifact@" + "c".repeat(40))), /uses allowlist/],
    ["a softened token step", inPublish((j) => j.replace("tr -d '[:space:]')", "tr -d ' ')")), /byte for byte/],
    ["the skip-check handed the token", inPublish((j) => j.replace("env -u NODE_AUTH_TOKEN node scripts/release-plan.mjs staged", "node scripts/release-plan.mjs staged")), /byte for byte/],
    ["a softened stage step", inPublish((j) => j.replace("--access public ", "--access public --otp 1 ")), /byte for byte/],
    ["a fixed tag", inPublish((j) => replaceLast(j, '--tag "$TAG"', "--tag latest")), /flags/],
  ];
  for (const [name, mutated, expected] of mutations) {
    expect(mutated, name).not.toBe(text);
    expect(workflowProblems(mutated).join("\n"), name).toMatch(expected);
  }
});

test("the package job exports the sha512 the publish job compares", () => {
  expect(doc.jobs.package.outputs.tarball_sha512).toBe("${{ steps.pack.outputs.tarball_sha512 }}");
  const pack = doc.jobs.package.steps.find((s: any) => s.id === "pack");
  expect(pack.run).toContain("tarball_sha512=sha512-");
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
  if (nodeBody === undefined) symlinkSync(realNode, join(bin, "node"));
  else {
    writeFileSync(join(bin, "node"), nodeBody);
    chmodSync(join(bin, "node"), 0o755);
  }
  return { bin, env: { PATH: `${bin}:${process.env.PATH ?? ""}`, RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: join(dir, "toolcache"), NPM_CONFIG_USERCONFIG: join(temp, ".npmrc") } };
}
const sha512Of = (bytes: Buffer | string) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** Build dl/ the way download-artifact leaves it: one release tarball holding package/package.json. */
function makeDl(dir: string, { version = "1.0.0-rc.1", manifest, name }: { version?: string; manifest?: Record<string, unknown>; name?: string } = {}) {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  mkdirSync(join(dir, "pkg", "package"), { recursive: true });
  writeFileSync(join(dir, "pkg", "package", "package.json"), JSON.stringify(manifest ?? prepareReleaseManifest(dev, version)));
  mkdirSync(join(dir, "dl"), { recursive: true });
  const tgz = join(dir, "dl", name ?? `opum-ai-core-${version}.tgz`);
  expect(spawnSync("tar", ["-czf", tgz, "-C", join(dir, "pkg"), "package"]).status).toBe(0);
  return { tgz, sha512: sha512Of(readFileSync(tgz)) };
}

test("the verify step accepts the package job's tarball and refuses changed bytes, a second tgz, a wrong name and a manifest that fails release mode", () => {
  const step = stepNamed("Verify the downloaded tarball");
  const env = (sha512: string) => ({ VERSION: "1.0.0-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512: sha512 });
  const run = (dir: string, sha512: string) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", ...env(sha512) } });

  const good = workdir();
  const built = makeDl(good);
  expect(run(good, built.sha512).status).toBe(0);

  const changed = workdir();
  makeDl(changed);
  expect(run(changed, sha512Of("other bytes")).status).toBe(1);

  const second = workdir();
  const two = makeDl(second);
  writeFileSync(join(second, "dl", "extra.tgz"), "x");
  expect(run(second, two.sha512).status).toBe(1);

  const renamed = workdir();
  const wrong = makeDl(renamed, { name: "opum-ai-core-other.tgz" });
  expect(run(renamed, wrong.sha512).status).toBe(1);

  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const bad = workdir();
  const privateCopy = makeDl(bad, { manifest: dev }); // still private: fails release mode
  expect(run(bad, privateCopy.sha512).status).toBe(1);
  const wrongVersion = workdir();
  const wv = makeDl(wrongVersion, { manifest: prepareReleaseManifest(dev, "1.0.0") });
  expect(run(wrongVersion, wv.sha512).status).toBe(1);
});

test("the token and skip-check step refuses an empty, blank or placeholder token and proceeds with a real-shaped one", () => {
  const step = stepNamed("Require the stage-only token");
  const dir = workdir();
  let runner = runnerBin(dir, 'if [ "$1 $2" = "stage list" ]; then echo "[]"; exit 0; fi');
  const run = (token: string | undefined) =>
    spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      encoding: "utf8",
      cwd: dir,
      env: { ...runner.env, VERSION: "1.0.0-rc.1", ...(token === undefined ? {} : { NODE_AUTH_TOKEN: token }) },
    });
  const ok = run("npm_dummyTokenValue0123456789");
  expect(ok.status, ok.stdout + ok.stderr).toBe(0);
  expect(ok.stdout).not.toContain("dummyTokenValue");
  expect(ok.stderr).not.toContain("dummyTokenValue");
  for (const bad of [undefined, "", "   ", "\n", "undefined", "null", "XXXXX-XXXXX-XXXXX-XXXXX"])
    expect(run(bad).status, JSON.stringify(bad)).toBe(1);
  // A staged copy of this version refuses even with a good token.
  rmSync(join(dir, "toolcache"), { recursive: true });
  runner = runnerBin(dir, 'if [ "$1 $2" = "stage list" ]; then echo \'[{"version":"1.0.0-rc.1","id":"x"}]\'; exit 0; fi');
  expect(run("npm_dummyTokenValue0123456789").status).toBe(1);
  // An unreadable list refuses too.
  rmSync(join(dir, "toolcache"), { recursive: true });
  runner = runnerBin(dir, 'echo "not json"; exit 0');
  expect(run("npm_dummyTokenValue0123456789").status).toBe(1);
});

test("the skip-check runs without the token in its environment, and the token step still passes the token to npm", () => {
  const step = stepNamed("Require the stage-only token");
  const dir = workdir();
  const runner = runnerBin(dir, 'if [ "$1 $2" = "stage list" ]; then echo "npm sees: ${NODE_AUTH_TOKEN:-unset}" > npm-saw; echo "[]"; exit 0; fi', '#!/bin/sh\necho "node sees: ${NODE_AUTH_TOKEN:-unset}" > node-saw\nexit 0\n');
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    encoding: "utf8",
    cwd: dir,
    env: { ...runner.env, VERSION: "1.0.0-rc.1", NODE_AUTH_TOKEN: "npm_dummyTokenValue0123456789" },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(readFileSync(join(dir, "npm-saw"), "utf8")).toContain("npm_dummyTokenValue0123456789");
  expect(readFileSync(join(dir, "node-saw"), "utf8")).toBe("node sees: unset\n");
});

test("release mode requires publishConfig to be exactly {access: public}, and the staged check validates its version", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const copy = prepareReleaseManifest(dev, "1.0.0-rc.1");
  expect(() => assertManifest(copy, { release: "1.0.0-rc.1" })).not.toThrow();
  expect(() => assertManifest({ ...copy, publishConfig: { access: "public", registry: "https://evil.example" } }, { release: "1.0.0-rc.1" })).toThrow(/publishConfig/);
  expect(() => assertManifest({ ...copy, publishConfig: { access: "restricted" } }, { release: "1.0.0-rc.1" })).toThrow();
  expect(() => checkNotStaged([], "1.0.0\nx")).toThrow("not 1.0.0");
  expect(() => checkNotStaged([], "")).toThrow();
  expect(() => checkNotStaged([], "1.0.0")).not.toThrow();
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
  expect(node("scripts/release-plan.mjs", "plan", "--version", "1.0.0", "--tag", "latest", "--status", "404").status).toBe(1);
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
