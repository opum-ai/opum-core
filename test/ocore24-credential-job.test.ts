import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GRAMMAR } from "../scripts/release-plan.mjs";
import { RELEASE_VERSION, prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import {
  ARMED,
  GUARD_RUN,
  INPUTS_RUN,
  INSTALL_RUN,
  OIDC_NAMES,
  PLAN_HEAD_RUN,
  PLAN_VERIFY_RUN,
  PREFLIGHT_RUN,
  REFUSAL_RUN,
  STAGED_JQ,
  STAGE_RUN,
  TOKEN_RUN,
  VERIFY_RUN,
  repoCodeProblems,
  workflowProblems,
  workflowProblemsWithRoute,
} from "./release-workflow-scan";

/**
 * OCORE-24 (DEC-331 a7, option B): the credential job has NO checkout and runs NO repository code.
 * Planning, the inputs, the environment preflight and the PROVEN == GITHUB_SHA proof run in the
 * secret-free plan job; the credential job re-checks every value inline, takes the tarball by the
 * producer's artifact id and digest, and runs every npm call under `env -i` with an exact NAME=value
 * list. Every rule is proved red beside the clean real file in the same run, and the shell the job
 * runs is run for real here against a fake npm that dumps the environment it was given.
 *
 * The names in the stage call's allowlist are the ones npm 12.2.3 reads for provenance and OIDC:
 * node_modules/libnpmpublish/lib/provenance.js (GITHUB_ACTIONS via ci-info, GITHUB_WORKFLOW_REF,
 * GITHUB_REPOSITORY, GITHUB_SERVER_URL, GITHUB_EVENT_NAME, GITHUB_REPOSITORY_ID,
 * GITHUB_REPOSITORY_OWNER_ID, GITHUB_REF, GITHUB_SHA, RUNNER_ENVIRONMENT, GITHUB_RUN_ID,
 * GITHUB_RUN_ATTEMPT) and lib/utils/oidc.js (ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN).
 */

const root = join(__dirname, "..");
const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const verifyText = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const doc = Bun.YAML.parse(text) as any;
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore24-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const BASH = ["--noprofile", "--norc", "-eo", "pipefail", "-c"];
const SHA = "a".repeat(40);
const SHA512 = `sha512-${"A".repeat(86)}==`;
const REG = "--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/";
const PLAN_AT = text.indexOf("\n  plan:\n");
const PUBLISH_AT = text.indexOf("\n  publish:\n");
const NEXT_AT = text.indexOf("\n  # Prints the exact");
const inPublish = (change: (job: string) => string) => text.slice(0, PUBLISH_AT) + change(text.slice(PUBLISH_AT, NEXT_AT)) + text.slice(NEXT_AT);
const inPlan = (change: (job: string) => string) => text.slice(0, PLAN_AT) + change(text.slice(PLAN_AT, PUBLISH_AT)) + text.slice(PUBLISH_AT);
const must = (source: string, find: string, replace: string) => {
  expect(source.includes(find), `anchor not found: ${find.slice(0, 60)}`).toBe(true);
  return source.replace(find, () => replace);
};
const publishSteps: any[] = doc.jobs.publish.steps;
const planSteps: any[] = doc.jobs.plan.steps;

// --- positive control and structure ---------------------------------------------------------------

test("positive control: the real files scan clean, step 0 is armed, and the credential job has the B shape", () => {
  expect(ARMED).toBe(true);
  expect(workflowProblems(text)).toEqual([]);
  expect(Object.keys(doc.jobs)).toEqual(["gate", "package", "plan", "publish", "next-step"]);
  const publish = doc.jobs.publish;
  expect(publish["runs-on"]).toBe("ubuntu-latest");
  expect(Object.keys(publish)).toEqual(["name", "needs", "runs-on", "timeout-minutes", "environment", "concurrency", "permissions", "env", "steps"]);
  expect(publish.needs).toEqual(["package", "plan"]);
  expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
  expect(Object.keys(publish.env).sort()).toEqual(["ARTIFACT_ID", "PLAN_SHA512", "SHA512", "TAG", "VERSION"]);
  // no checkout, no repository file, no node: the whole job's run text, tokenised
  expect(publishSteps.some((s) => /checkout/.test(s.uses ?? ""))).toBe(false);
  for (const step of publishSteps.slice(1)) expect(repoCodeProblems(String(step.run ?? "")), step.name).toEqual([]);
  expect(publishSteps[0].run).toBe(REFUSAL_RUN);
  expect(publishSteps.length).toBe(9);
  // id-token: write sits on the credential job only
  expect(JSON.stringify({ ...doc, jobs: { ...doc.jobs, publish: undefined } })).not.toMatch(/id-token/);
  // the plan job is secret-free, holds the preflight and the PROVEN == GITHUB_SHA proof, and feeds the credential job
  expect(doc.jobs.plan.environment).toBeUndefined();
  expect(JSON.stringify(doc.jobs.plan)).not.toMatch(/secrets\.|id-token/);
  expect(planSteps.some((s) => s.run === PREFLIGHT_RUN)).toBe(true);
  expect(planSteps.some((s) => s.run === PLAN_HEAD_RUN)).toBe(true);
  expect(PLAN_HEAD_RUN).toContain('test "$PROVEN" = "$GITHUB_SHA"');
  // the secret is read in exactly the two npm steps
  expect(publishSteps.filter((s) => JSON.stringify(s).includes("secrets.")).length).toBe(2);
  // the tarball arrives by the producer's artifact id, and plan re-verifies by the same id
  for (const list of [publishSteps, planSteps])
    expect(list.find((s) => /download-artifact/.test(s.uses ?? "")).with).toEqual({ "artifact-ids": "${{ needs.package.outputs.artifact_id }}", path: "dl", "merge-multiple": true });
  // an option that tries to supply a route or disarm the scan changes nothing
  const removed = text.replace(/      - name: Refuse every release until[\s\S]*?exit 1\n/, "");
  expect(removed).not.toBe(text);
  expect((workflowProblems as (...args: unknown[]) => string[])(removed, { route: [], armed: false }).join("\n")).toMatch(/first step/);
  expect(workflowProblemsWithRoute(removed, verifyText, { armed: false })).toEqual([]);
  expect(workflowProblemsWithRoute(removed, verifyText, {}).join("\n")).toMatch(/first step/);
});

// --- the static rules, each red ------------------------------------------------------------------

test("each credential-job rule goes red when its line is mutated", () => {
  const GUARD_BLOCK = GUARD_RUN.split("\n").map((l) => (l === "" ? "" : "          " + l)).join("\n").trimEnd();
  const noGuard = (j: string) => j.split(GUARD_BLOCK + "\n").join("");
  const cases: Array<[string, string, RegExp]> = [
    // job shape
    ["publish on another runner", inPublish((j) => must(j, "runs-on: ubuntu-latest", "runs-on: ubuntu-22.04")), /runs-on/],
    ["publish on a self-hosted runner", inPublish((j) => must(j, "runs-on: ubuntu-latest", "runs-on: [self-hosted]")), /runs-on|self-hosted/],
    ["a container on publish", inPublish((j) => must(j, "    environment: npm-release\n", "    environment: npm-release\n    container: node:22\n")), /keys are not exactly/],
    ["services on publish", inPublish((j) => must(j, "    environment: npm-release\n", "    environment: npm-release\n    services: {}\n")), /keys are not exactly/],
    ["outputs on publish", inPublish((j) => must(j, "    environment: npm-release\n", "    environment: npm-release\n    outputs:\n      x: y\n")), /keys are not exactly/],
    ["a defaults key on publish", inPublish((j) => must(j, "    environment: npm-release\n", "    environment: npm-release\n    defaults:\n      run:\n        working-directory: x\n")), /keys are not exactly|working-directory/],
    ["an extra step key", inPublish((j) => must(j, "      - name: Re-check the values this job received (presence and grammar)\n        shell: bash\n", "      - name: Re-check the values this job received (presence and grammar)\n        shell: bash\n        timeout-minutes: 5\n")), /keys \[/],
    ["a working-directory on a step", inPublish((j) => must(j, "      - name: Re-check the values this job received (presence and grammar)\n        shell: bash\n", "      - name: Re-check the values this job received (presence and grammar)\n        shell: bash\n        working-directory: /tmp\n")), /working-directory/],
    // no checkout, no repository code
    ["a checkout in publish", inPublish((j) => must(j, "      - uses: actions/setup-node@", "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          persist-credentials: false\n      - uses: actions/setup-node@")), /checkout/],
    ["a repository script run in the guard step", inPublish((j) => must(j, GUARD_BLOCK + "\n      - name: Require", GUARD_BLOCK + "\n          node scripts/release-plan.mjs staged\n      - name: Require")), /run text is not byte for byte|node/],
    ["npm install -g at another version", inPublish((j) => must(j, "npm@12.2.3", "npm@12.2.4")), /byte for byte|outside the four pinned/],
    ["--registry dropped from npm stage list", inPublish((j) => must(j, "--json --registry=https://registry.npmjs.org/ ", "--json ")), /byte for byte|outside the four pinned/],
    ["the scope registry dropped from npm stage publish", inPublish((j) => must(j, ' --tag "$TAG" --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/', ' --tag "$TAG" --registry=https://registry.npmjs.org/')), /byte for byte|outside the four pinned/],
    ["another registry on npm stage publish", inPublish((j) => must(j, '--tag "$TAG" --registry=https://registry.npmjs.org/', '--tag "$TAG" --registry=https://registry.evil.example/')), /byte for byte|outside the four pinned/],
    // uses and with
    ["download-artifact by name", inPublish((j) => must(j, "          artifact-ids: ${{ needs.package.outputs.artifact_id }}\n", "          name: opum-core-release-tarball\n")), /with: is not exactly/],
    ["download-artifact from another run", inPublish((j) => must(j, "          path: dl\n", "          path: dl\n          run-id: 1\n          github-token: x\n")), /with: is not exactly/],
    ["download-artifact artifact id from the plan job", inPublish((j) => must(j, "          artifact-ids: ${{ needs.package.outputs.artifact_id }}\n", "          artifact-ids: ${{ needs.plan.outputs.artifact_id }}\n")), /with: is not exactly/],
    ["setup-node with a mirror", inPublish((j) => must(j, "          registry-url: https://registry.npmjs.org\n", "          registry-url: https://registry.npmjs.org\n          mirror: https://evil.example\n")), /with: is not exactly/],
    ["setup-node at another SHA", inPublish((j) => must(j, "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444", "actions/setup-node@" + "b".repeat(40))), /is not actions\/setup-node|allowlist/],
    ["setup-node at a tag", inPublish((j) => must(j, "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0", "actions/setup-node@v5")), /not pinned|allowlist|is not actions/],
    ["another action in publish", inPublish((j) => must(j, "      - uses: actions/setup-node@", "      - uses: actions/cache@" + "c".repeat(40) + "\n      - uses: actions/setup-node@")), /allowlist/],
    ["an env on a uses step", inPublish((j) => must(j, "          registry-url: https://registry.npmjs.org\n", "          registry-url: https://registry.npmjs.org\n        env:\n          X: y\n")), /carries an env|keys \[/],
    // the digest check
    ["the digest comparison removed", inPublish((j) => must(j, '          [[ "$got" == "$SHA512" ]] || { echo "::error::the downloaded tarball is not the package job\'s bytes (sha512 mismatch)"; exit 1; }\n', "")), /byte for byte/],
    ["the digest taken from the plan output", inPublish((j) => must(j, "      SHA512: ${{ needs.package.outputs.tarball_sha512 }}\n", "      SHA512: ${{ needs.plan.outputs.sha512 }}\n")), /env values/],
    ["the plan digest comparison removed", inPublish((j) => must(j, '[[ $PLAN_SHA512 == "$SHA512" ]] || { echo "::error::the plan job\'s re-verified sha512 is not the package job\'s digest"; exit 1; }\n          ', "")), /byte for byte/],
    // env
    ["VERSION from a dispatch input", inPublish((j) => must(j, "VERSION: ${{ needs.plan.outputs.version }}", "VERSION: ${{ inputs.version }}")), /env values/],
    ["an extra env key", inPublish((j) => must(j, "      ARTIFACT_ID:", "      EXTRA: x\n      ARTIFACT_ID:")), /env keys/],
    ["PROVEN back in the env", inPublish((j) => must(j, "      ARTIFACT_ID:", "      PROVEN: ${{ needs.gate.outputs.proven_sha }}\n      ARTIFACT_ID:")), /env keys/],
    ["a secret in the job env", inPublish((j) => must(j, "      ARTIFACT_ID:", "      NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n      ARTIFACT_ID:")), /env keys|secret/],
    ["an extra env key on the token step", inPublish((j) => must(j, "          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n        run: |\n          for", "          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n          X: y\n        run: |\n          for")), /env/],
    // forbidden names, one by one
    ...["BASH_ENV", "ENV", "NODE_OPTIONS", "GITHUB_ENV", "GITHUB_PATH"].map((name): [string, string, RegExp] => [`${name} added to the next-step job env (anywhere in the workflow text)`, inPublish((j) => must(j, "          registry-url: https://registry.npmjs.org\n", "          registry-url: https://registry.npmjs.org\n")).replace("  next-step:\n    name:", `  next-step:\n    env:\n      ${name}: x\n    name:`), /BASH_ENV, ENV, NODE_OPTIONS, GITHUB_ENV or GITHUB_PATH/]),
    ...["BASH_ENV", "ENV", "NODE_OPTIONS", "GITHUB_ENV", "GITHUB_PATH"].map((name): [string, string, RegExp] => [`${name} on the secretless guard step's env`, inPublish((j) => must(j, "no secret in this step)\n        shell: bash\n", `no secret in this step)\n        shell: bash\n        env:\n          ${name}: x\n`)), /BASH_ENV, ENV, NODE_OPTIONS, GITHUB_ENV or GITHUB_PATH/]),
    ["GITHUB_ENV written by a credential step", inPublish((j) => must(j, "          echo \"the stage-only token is present", "          echo X=y >> \"$GITHUB_ENV\"\n          echo \"the stage-only token is present")), /GITHUB_ENV/],
    // the runtime guards, each removed
    ["the guard step removed", inPublish((j) => must(j, "      - name: Guard before the token -- refuse a code-running variable, a committed .npmrc or a foreign npm config (no secret in this step)\n        shell: bash\n        run: |\n" + GUARD_BLOCK + "\n", "")), /live steps|secretless guard|step 6/],
    ["the guard missing from the token step", inPublish((j) => { const at = j.indexOf("        run: |\n" + GUARD_BLOCK + "\n          token="); return j.slice(0, at) + "        run: |\n          token=" + j.slice(at + ("        run: |\n" + GUARD_BLOCK + "\n          token=").length); }), /byte for byte/],
    ["the guard missing from the install step", inPublish((j) => must(j, "run: |\n" + GUARD_BLOCK + '\n          "${clean[@]}" "$npm" install', 'run: |\n          "${clean[@]}" "$npm" install')), /byte for byte/],
    ["`test ! -e .npmrc` removed", inPublish((j) => noGuard(j).length ? j.split("          test ! -e .npmrc\n").join("") : j), /byte for byte/],
    ["the toolcache pin removed", inPublish((j) => j.split('"$RUNNER_TOOL_CACHE"/node/*) ;;').join("*) ;;")), /byte for byte/],
    ["the userconfig contents check removed", inPublish((j) => j.split('          [ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\n').join("")), /byte for byte/],
    ["the globalconfig check removed", inPublish((j) => j.split(' && [ ! -e "$globalconfig" ]').join("")), /byte for byte/],
    ["ENV dropped from the refused list", inPublish((j) => j.split("for name in BASH_ENV ENV NODE_OPTIONS LD_PRELOAD").join("for name in BASH_ENV NODE_OPTIONS LD_PRELOAD")), /byte for byte/],
    ["LD_AUDIT dropped from the refused list", inPublish((j) => j.split("LD_LIBRARY_PATH LD_AUDIT; do").join("LD_LIBRARY_PATH; do")), /byte for byte/],
    ["the project-root pin removed", inPublish((j) => j.split('[ "$("${clean[@]}" "$npm" prefix)" = "$PWD" ] || { echo "::error::the npm project root is not the empty workspace; refusing. Nothing was staged."; exit 1; }\n          ').join("")), /byte for byte/],
    ["the member-list check removed", inPublish((j) => must(j, "          [ \"$(/usr/bin/grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]", "          true # [ \"$(/usr/bin/grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]")), /byte for byte/],
    ["the publishConfig rule loosened", inPublish((j) => must(j, ".publishConfig == {\"access\": \"public\"}", "(.publishConfig | type) == \"object\"")), /byte for byte/],
    ["the dl listing pin loosened", inPublish((j) => must(j, "/usr/bin/find dl -mindepth 1", "/usr/bin/find dl -name '*.tgz'")), /byte for byte/],
    ["package-manager-cache dropped from publish's setup-node", inPublish((j) => must(j, "          package-manager-cache: false\n", "")), /with: is not exactly/],
    ["package-manager-cache dropped from plan's setup-node", inPlan((j) => must(j, "          package-manager-cache: false\n", "")), /with: is not exactly/],
    ["the plan job's member-list check removed", inPlan((j) => must(j, "          [ \"$(grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]", "          true # [ \"$(grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]")), /plan step 5 run text/],
    ["env -i dropped from the stage call", inPublish((j) => must(j, '          /usr/bin/env -i "PATH=$bin:/usr/bin:/bin" "HOME=$HOME" "NPM_CONFIG_USERCONFIG=$RUNNER_TEMP/.npmrc" "NODE_AUTH_TOKEN=$NODE_AUTH_TOKEN" "ACTIONS_ID', '          "ACTIONS_ID')), /byte for byte|outside the four pinned/],
    ["an extra name on the stage call's allowlist", inPublish((j) => must(j, '"RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT"', '"RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT" "NODE_OPTIONS=$NODE_OPTIONS"')), /byte for byte|NODE_OPTIONS/],
    ["the skip-check filter softened", inPublish((j) => must(j, "(any(.[]; .version == $v) | not)", "(any(.[]; .version == $v) | not) or true")), /byte for byte/],
    ["the skip-check dropped", inPublish((j) => must(j, " staged.json > /dev/null ||", " staged.json > /dev/null; true ||")), /byte for byte/],
    // needs, permissions, ids, duplicates
    ["publish needing the gate too", inPublish((j) => must(j, "needs: [package, plan]", "needs: [gate, package, plan]")), /need exactly package and plan/],
    ["publish not needing the plan job", inPublish((j) => must(j, "needs: [package, plan]", "needs: [package]")), /need exactly package and plan/],
    ["id-token on the plan job", inPlan((j) => must(j, "      actions: read\n", "      actions: read\n      id-token: write\n")), /id-token|permission/],
    ["id-token missing from publish", inPublish((j) => must(j, "      id-token: write\n", "")), /permissions are not exactly/],
    ["actions: write on publish", inPublish((j) => must(j, "      id-token: write\n", "      id-token: write\n      actions: write\n")), /permission/],
    ["a secret in the plan job", inPlan((j) => must(j, "          GH_TOKEN: ${{ github.token }}", "          GH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}")), /secret/],
    ["an environment on the plan job", inPlan((j) => must(j, "    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest\n    environment: npm-release\n")), /environment|keys/],
    ["a duplicate steps key in publish", inPublish((j) => must(j, "    steps:\n      - name: Refuse", "    steps: []\n    steps:\n      - name: Refuse")), /duplicate key steps/],
    ["a << merge key in publish", inPublish((j) => must(j, "    env:\n      VERSION:", "    <<: {x: y}\n    env:\n      VERSION:")), /merge key/],
    // the plan job: the preflight, PROVEN == GITHUB_SHA, the inputs
    ["the preflight removed from the plan job", inPlan((j) => j.replace(/      - name: Preflight[\s\S]*$/, "\n")), /plan job has 6 live steps|plan step 7/],
    ["the PROVEN == GITHUB_SHA proof removed", inPlan((j) => must(j, '          test "$PROVEN" = "$GITHUB_SHA"\n', "")), /plan step 2 run text/],
    ["the plan job's digest comparison removed", inPlan((j) => must(j, '          [[ "$got" == "$SHA512" ]] || { echo "::error::the downloaded tarball is not the package job\'s bytes (sha512 mismatch)"; exit 1; }\n', "")), /plan step 5 run text/],
    ["the plan job's outputs from an input", inPlan((j) => must(j, "tag: ${{ steps.verify.outputs.tag }}", "tag: ${{ inputs.tag }}")), /plan job outputs/],
    ["the plan job downloading by name", inPlan((j) => must(j, "          artifact-ids: ${{ needs.package.outputs.artifact_id }}\n", "          name: opum-core-release-tarball\n")), /with: is not exactly/],
    ["the package job exporting no artifact id", must(text, "      artifact_id: ${{ steps.upload.outputs.artifact-id }}\n", ""), /artifact_id/],
    // step 0
    ["step 0 with an extra key", must(text, "      - name: Refuse every release until the route-complete test removes this step (OCORE-24 PR 2)\n        shell: bash\n", "      - name: Refuse every release until the route-complete test removes this step (OCORE-24 PR 2)\n        shell: bash\n        continue-on-error: true\n"), /first step|continue-on-error/],
    ["step 0 softened", must(text, "exit 1\n      - name: Re-check", "exit 0\n      - name: Re-check"), /first step/],
  ];
  for (const [label, mutated, re] of cases) {
    expect(mutated, `${label} did not change the file`).not.toBe(text);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(re);
  }
  // the route comes from TEXT through the inner function, from disk through the entry point
  expect(workflowProblemsWithRoute(text, verifyText.replace('--proven-sha "$PROVEN"', '--proven-sha "$PROVEN" --skip')).join("\n")).toMatch(/release-verify\.yml: the G3 step is not byte for byte/);
});

test("the tokenised repository-code rule refuses a runtime, a script and an unpinned npm call, and accepts every real credential run", () => {
  const reds: Array<[string, string, RegExp]> = [
    ["node", "node x.js\n", /runs node/],
    ["a node path", '"$node" --version\n/usr/bin/node a\n', /runs node/],
    ["bun", "bun run build\n", /runs bun/],
    ["bunx", "bunx tsc\n", /runs bunx|runs tsc/],
    ["npx", "npx cowsay\n", /runs npx/],
    ["a scripts path", "./scripts/release-plan.mjs inputs\n", /scripts\/|script or file/],
    ["a script file", "bash ./x.sh\n", /script or file/],
    ["a bare npm", "npm publish\n", /bare npm/],
    ["npm run", '"$npm" run build\n', /four pinned forms/],
    ["npm install of something else", '"$npm" install -g evil\n', /four pinned forms/],
    ["npm publish by the variable", '"$npm" publish ./x.tgz\n', /four pinned forms/],
    ["stage publish without the registry", '"${clean[@]}" "$npm" stage publish "./dl/opum-ai-core-${VERSION}.tgz" --provenance --access public --ignore-scripts --tag "$TAG"\n', /four pinned forms/],
  ];
  for (const [label, run, re] of reds) expect(repoCodeProblems(run).join("\n"), label).toMatch(re);
  for (const step of publishSteps.slice(1)) expect(repoCodeProblems(String(step.run ?? "")), String(step.name)).toEqual([]);
  expect(repoCodeProblems(INSTALL_RUN)).toEqual([]);
  expect(repoCodeProblems(TOKEN_RUN)).toEqual([]);
  expect(repoCodeProblems(STAGE_RUN)).toEqual([]);
});

// --- the shell the credential job runs, run for real ----------------------------------------------
const SETUP_NODE_NPMRC = "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false";
const REAL_NODE = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
// A fake npm (a node script, so it adds no variables of its own) that logs the args and the exact environment it was given.
const FAKE_NPM = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const d = __dirname, a = process.argv.slice(2);
const ov = (n) => { try { return fs.readFileSync(path.join(d, n), "utf8").trim(); } catch { return null; } };
fs.appendFileSync(path.join(d, "calls.jsonl"), JSON.stringify({ args: a, env: process.env }) + "\\n");
const k = a.join(" ");
if (k === "config get userconfig") { console.log(ov("userconfig") ?? process.env.NPM_CONFIG_USERCONFIG); process.exit(0); }
if (k === "config get globalconfig") { console.log(ov("globalconfig") ?? path.join(d, "g/etc/npmrc")); process.exit(0); }
if (k === "prefix") { console.log(ov("prefix") ?? process.cwd()); process.exit(0); }
if (k === "prefix -g") { console.log(path.join(d, "g")); process.exit(0); }
if (k === "stage publish --help") process.exit(ov("nostage") === null ? 0 : 1);
if (a[0] === "install") process.exit(0);
if (a[0] === "stage" && a[1] === "list") { const b = ov("staged.json"); process.stdout.write(b === null ? "[]" : b); process.exit(ov("listfails") === null ? 0 : 1); }
if (a[0] === "stage" && a[1] === "publish") process.exit(0);
process.exit(9);
`;
type Setup = { env?: Record<string, string>; before?: (ctx: { dir: string; bin: string; temp: string; cwd: string }) => void; npmrc?: string; elsewhere?: "npm" | "node"; cwdFiles?: Record<string, string> };
/** A runner as the credential job expects: npm and node under $RUNNER_TOOL_CACHE/node, setup-node's .npmrc in RUNNER_TEMP, an EMPTY workspace as cwd. */
function runner(run: string, { env = {}, before = () => {}, npmrc = SETUP_NODE_NPMRC, elsewhere }: Setup = {}) {
  const dir = tmp();
  const temp = join(dir, "runner-temp");
  const cache = join(dir, "toolcache");
  const bin = join(cache, "node", "22.0.0", "x64", "bin");
  const other = join(dir, "other-bin");
  const cwd = join(dir, "workspace");
  for (const path of [temp, bin, other, cwd]) mkdirSync(path, { recursive: true });
  writeFileSync(join(temp, ".npmrc"), npmrc);
  for (const [where, name] of [[elsewhere === "npm" ? other : bin, "npm"], [elsewhere === "node" ? other : bin, "node"]] as const) {
    if (name === "npm") {
      writeFileSync(join(where, "npm"), FAKE_NPM);
      chmodSync(join(where, "npm"), 0o755);
    } else symlinkSync(REAL_NODE, join(where, "node"));
  }
  // the fake npm also lives in the toolcache bin when only node is displaced (the guard resolves npm first)
  before({ dir, bin, temp, cwd });
  const PATH = `${elsewhere ? other + ":" : ""}${bin}:${process.env.PATH ?? ""}`;
  const result = spawnSync("bash", [...BASH, run], {
    encoding: "utf8",
    cwd,
    env: {
      PATH,
      HOME: temp,
      RUNNER_TEMP: temp,
      RUNNER_TOOL_CACHE: cache,
      NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
      VERSION: "1.0.0-rc.1",
      TAG: "release-candidate",
      NODE_AUTH_TOKEN: "npm_dummyStageToken0123456789",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-dummy",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "opum-ai/opum-core",
      GITHUB_REPOSITORY_ID: "1",
      GITHUB_REPOSITORY_OWNER_ID: "2",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_RUN_ID: "3",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_SHA: SHA,
      GITHUB_WORKFLOW_REF: "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/main",
      RUNNER_ENVIRONMENT: "github-hosted",
      ...env,
    },
  });
  const calls = existsSync(join(bin, "calls.jsonl")) ? readFileSync(join(bin, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; env: Record<string, string> }) : [];
  return { dir, bin, temp, cwd, result, calls };
}
// macOS adds __CF_USER_TEXT_ENCODING to every process it starts; it is not something the step passed.
const names = (env: Record<string, string>) => Object.keys(env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort();
const out = (r: { result: { stdout: string; stderr: string } }) => r.result.stdout + r.result.stderr;
const stageCalls = (r: ReturnType<typeof runner>, verb: string) => r.calls.filter((c) => c.args[0] === "stage" && c.args[1] === verb && c.args[2] !== "--help");

test("the guard accepts a clean runner and refuses each code-running variable, .npmrc and foreign npm config, proved both ways", () => {
  const clean = runner(GUARD_RUN);
  expect(clean.result.status, out(clean)).toBe(0);
  const reds: Array<[string, Setup]> = [
    ["BASH_ENV", { env: { BASH_ENV: "/dev/null" } }],
    ["BASH_ENV set but empty", { env: { BASH_ENV: "" } }],
    ["ENV", { env: { ENV: "/dev/null" } }],
    ["NODE_OPTIONS", { env: { NODE_OPTIONS: "--require /dev/null" } }],
    ["LD_PRELOAD", { env: { LD_PRELOAD: "/tmp/x.so" } }],
    ["LD_LIBRARY_PATH", { env: { LD_LIBRARY_PATH: "/tmp" } }],
    ["LD_AUDIT", { env: { LD_AUDIT: "/tmp/a.so" } }],
    ["a project root other than the workspace (an ancestor package.json)", { before: ({ bin }) => writeFileSync(join(bin, "prefix"), "/home/runner/work") }],
    ["NODE_OPTIONS set but empty", { env: { NODE_OPTIONS: "" } }],
    ["a .npmrc in the workspace", { before: ({ cwd }) => writeFileSync(join(cwd, ".npmrc"), "registry=https://evil.example/\n") }],
    ["a dangling .npmrc symlink", { before: ({ cwd }) => symlinkSync("/nonexistent-target", join(cwd, ".npmrc")) }],
    ["a .npmrc directory", { before: ({ cwd }) => mkdirSync(join(cwd, ".npmrc")) }],
    ["a foreign NPM_CONFIG_USERCONFIG", { env: { NPM_CONFIG_USERCONFIG: "/tmp/other.npmrc" } }],
    ["npm reporting another userconfig", { before: ({ bin }) => writeFileSync(join(bin, "userconfig"), "/home/runner/.npmrc") }],
    ["setup-node's file with an extra registry line", { npmrc: SETUP_NODE_NPMRC + "\n@opum-ai:registry=https://evil.example/" }],
    ["setup-node's file with another registry", { npmrc: SETUP_NODE_NPMRC.replace("registry=https://registry.npmjs.org/", "registry=https://evil.example/") }],
    ["setup-node's file with always-auth true", { npmrc: SETUP_NODE_NPMRC.replace("always-auth=false", "always-auth=true") }],
    ["setup-node's file with a proxy line", { npmrc: "proxy=http://evil.example:3128/\n" + SETUP_NODE_NPMRC }],
    ["npm reporting a non-default globalconfig", { before: ({ bin }) => writeFileSync(join(bin, "globalconfig"), "/etc/npmrc") }],
    ["a globalconfig file that exists", { before: ({ bin }) => { mkdirSync(join(bin, "g/etc"), { recursive: true }); writeFileSync(join(bin, "g/etc/npmrc"), "registry=https://evil.example/\n"); } }],
    ["a builtin npmrc beside npm", { before: ({ bin }) => { mkdirSync(join(bin, "../lib/node_modules/npm"), { recursive: true }); writeFileSync(join(bin, "../lib/node_modules/npm/npmrc"), "registry=https://evil.example/\n"); } }],
    ["an npm outside the toolcache first on PATH", { elsewhere: "npm" }],
    ["a node outside the toolcache first on PATH", { elsewhere: "node" }],
  ];
  for (const [label, setup] of reds) {
    const bad = runner(GUARD_RUN, setup);
    expect(bad.result.status, `${label}: ${out(bad)}`).toBe(1);
    expect(bad.result.stdout, label).toContain("::error::");
  }
});

test("BASH_ENV is sourced before a step's first line, so the secretless guard step is what keeps it from the token", () => {
  const marker = join(tmp(), "sourced");
  const hook = join(tmp(), "hook.sh");
  writeFileSync(hook, `touch ${marker}\n`);
  const bad = runner(GUARD_RUN, { env: { BASH_ENV: hook } });
  expect(bad.result.status).toBe(1);
  expect(existsSync(marker)).toBe(true);
  const guardStep = publishSteps.find((s) => s.run === GUARD_RUN);
  expect(guardStep).toBeDefined();
  expect(Object.keys(guardStep).sort()).toEqual(["name", "run", "shell"]);
});

test("the token step: the allowlist reaches npm exactly, and an injected NODE_OPTIONS, npm_config_registry, HTTPS_PROXY or LD_PRELOAD never does", () => {
  const green = runner(TOKEN_RUN);
  expect(green.result.status, out(green)).toBe(0);
  const lists = stageCalls(green, "list");
  expect(lists.length).toBe(1);
  expect(lists[0]!.args).toEqual(["stage", "list", "@opum-ai/core", "--json", ...REG.split(" ")]);
  // the exact allowlist, and nothing else, with the pinned values
  expect(names(lists[0]!.env)).toEqual(["HOME", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "PATH"]);
  expect(lists[0]!.env.PATH).toBe(`${green.bin}:/usr/bin:/bin`);
  expect(lists[0]!.env.NODE_AUTH_TOKEN).toBe("npm_dummyStageToken0123456789");
  // every npm call in the step, including the guard's config reads, ran under the exact env too
  for (const call of green.calls) expect(names(call.env).every((k) => ["HOME", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "PATH"].includes(k)), JSON.stringify(call.args)).toBe(true);
  // the injected variables: the ones the guard refuses stop the step before npm; the rest are present in the step and absent from npm
  const hostile = { npm_config_registry: "https://evil.example/", NPM_CONFIG_REGISTRY: "https://evil.example/", npm_config_userconfig: "/tmp/x", HTTPS_PROXY: "http://evil.example:3128", https_proxy: "http://evil.example:3128", NODE_EXTRA_CA_CERTS: "/tmp/ca.pem", NODE_TLS_REJECT_UNAUTHORIZED: "0", SSL_CERT_FILE: "/tmp/ca.pem", GITHUB_ENV: "/tmp/env", GITHUB_PATH: "/tmp/path", npm_config_globalconfig: "/tmp/g" };
  const noisy = runner(TOKEN_RUN, { env: hostile });
  expect(noisy.result.status, out(noisy)).toBe(0);
  expect(names(stageCalls(noisy, "list")[0]!.env)).toEqual(["HOME", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "PATH"]);
  for (const name of Object.keys(hostile)) for (const call of noisy.calls) expect(call.env[name], name).toBeUndefined();
  for (const [name, value] of [["NODE_OPTIONS", "--require /tmp/x.js"], ["BASH_ENV", "/dev/null"], ["ENV", "/dev/null"], ["LD_PRELOAD", "/tmp/x.so"], ["LD_LIBRARY_PATH", "/tmp"], ["LD_AUDIT", "/tmp/a.so"]] as const) {
    const bad = runner(TOKEN_RUN, { env: { [name]: value } });
    expect(bad.result.status, name).toBe(1);
    expect(bad.calls.length, `${name}: npm must never run`).toBe(0);
  }
});

test("the stage step: npm gets the exact provenance allowlist and the pinned arguments, and nothing the runner or an attacker adds", () => {
  const hostile = { NODE_OPTIONS_X: "1", npm_config_registry: "https://evil.example/", HTTPS_PROXY: "http://evil.example:3128", GITHUB_TOKEN: "ghs_dummy", GH_TOKEN: "ghs_dummy", ACTIONS_RUNTIME_TOKEN: "rt", ACTIONS_CACHE_URL: "https://x" };
  const green = runner(STAGE_RUN, { env: hostile });
  expect(green.result.status, out(green)).toBe(0);
  const publishes = stageCalls(green, "publish");
  expect(publishes.length).toBe(1);
  expect(publishes[0]!.args).toEqual(["stage", "publish", "./dl/opum-ai-core-1.0.0-rc.1.tgz", "--provenance", "--access", "public", "--ignore-scripts", "--tag", "release-candidate", ...REG.split(" ")]);
  expect(names(publishes[0]!.env)).toEqual(["HOME", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "PATH", ...OIDC_NAMES].sort());
  for (const name of Object.keys(hostile)) expect(publishes[0]!.env[name], name).toBeUndefined();
  for (const [name, value] of [["NODE_OPTIONS", "--require /tmp/x.js"], ["BASH_ENV", "/dev/null"], ["ENV", "/dev/null"], ["LD_PRELOAD", "/tmp/x.so"], ["LD_LIBRARY_PATH", "/tmp"], ["LD_AUDIT", "/tmp/a.so"]] as const) {
    const bad = runner(STAGE_RUN, { env: { [name]: value } });
    expect(bad.result.status, name).toBe(1);
    expect(bad.calls.length, name).toBe(0);
  }
});

test("the install step pins npm 12.2.3 under the allowlist and refuses an npm without `npm stage`", () => {
  const green = runner(INSTALL_RUN);
  expect(green.result.status, out(green)).toBe(0);
  expect(green.calls.some((c) => c.args.join(" ") === "install -g npm@12.2.3 --ignore-scripts")).toBe(true);
  for (const call of green.calls) expect(names(call.env), JSON.stringify(call.args)).toEqual(["HOME", "NPM_CONFIG_USERCONFIG", "PATH"]);
  const noStage = runner(INSTALL_RUN, { before: ({ bin }) => writeFileSync(join(bin, "nostage"), "1") });
  expect(noStage.result.status).toBe(1);
  expect(noStage.result.stdout).toContain("stage command is missing");
});

test("the skip-check: a clean list proceeds; a staged version, an unreadable list, a non-array and a malformed entry refuse (inline jq, no repository code)", () => {
  const list = (body: string, extra: Setup = {}) => runner(TOKEN_RUN, { ...extra, before: (ctx) => { writeFileSync(join(ctx.bin, "staged.json"), body); extra.before?.(ctx); } });
  for (const ok of ["[]", '[{"version":"1.0.0-rc.2"}]', '[{"version":"0.9.0","x":1},{"version":"1.0.0"}]']) {
    const r = list(ok);
    expect(r.result.status, ok + out(r)).toBe(0);
  }
  for (const bad of ['[{"version":"1.0.0-rc.1"}]', '[{"version":"1.0.0"},{"version":"1.0.0-rc.1"}]', "not json", "", '{"version":"1.0.0-rc.2"}', "null", '[{"name":"x"}]', '[{"version":5}]', '["1.0.0-rc.1"]', '[null]']) {
    const r = list(bad);
    expect(r.result.status, `${bad}: ${out(r)}`).toBe(1);
    expect(r.result.stdout, bad).toContain("::error::");
  }
  const failing = list("[]", { before: ({ bin }) => writeFileSync(join(bin, "listfails"), "1") });
  expect(failing.result.status).toBe(1);
  // the filter runs without the token in its environment
  expect(TOKEN_RUN).toContain("/usr/bin/env -u NODE_AUTH_TOKEN /usr/bin/jq -e");
  expect(TOKEN_RUN).toContain(STAGED_JQ);
  // an empty, blank or placeholder token refuses before npm runs
  for (const token of ["", "   ", "undefined", "null", "XXXXX-XXXXX-XXXXX-XXXXX"]) {
    const r = runner(TOKEN_RUN, { env: { NODE_AUTH_TOKEN: token } });
    expect(r.result.status, `token ${JSON.stringify(token)}`).toBe(1);
    expect(stageCalls(r, "list").length).toBe(0);
  }
});

test("the received values are re-checked inline: good values pass; empty, malformed, newline-smuggled and mismatched ones refuse", () => {
  const good = { VERSION: "1.0.0-rc.1", TAG: "release-candidate", SHA512, PLAN_SHA512: SHA512, ARTIFACT_ID: "123456789" };
  const run = (env: Record<string, string>) => spawnSync("bash", [...BASH, INPUTS_RUN], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
  expect(run(good).status).toBe(0);
  expect(run({ ...good, VERSION: "1.0.0", TAG: "latest" }).status).toBe(0);
  for (const bad of [
    { VERSION: "" }, { VERSION: "1.0.0\nx" }, { VERSION: "1.0.0-rc.0" }, { VERSION: "2.0.0" },
    { TAG: "" }, { TAG: "stable" }, { TAG: "latest\nx" },
    { SHA512: "" }, { SHA512: "sha512-x" }, { SHA512: `${SHA512}\nx`, PLAN_SHA512: `${SHA512}\nx` },
    { PLAN_SHA512: "" }, { PLAN_SHA512: `sha512-${"B".repeat(86)}==` },
    { ARTIFACT_ID: "" }, { ARTIFACT_ID: "12x" }, { ARTIFACT_ID: "1".repeat(19) }, { ARTIFACT_ID: "1\n2" }, { ARTIFACT_ID: "-1" },
  ])
    expect(run({ ...good, ...bad }).status, JSON.stringify(bad)).toBe(1);
  const hostile = run({ ...good, VERSION: "x\n::error::forged" });
  expect(hostile.stdout.split("\n").filter((l) => l !== "").length).toBe(1);
  // the bash grammar literals equal the script's
  expect(INPUTS_RUN).toContain(`[[ $SHA512 =~ ${GRAMMAR.sha512} ]]`);
  expect(INPUTS_RUN).toContain(`[[ $VERSION =~ ${RELEASE_VERSION.source} ]]`);
});

// --- the digest check, inline ---------------------------------------------------------------------
const sha512Of = (bytes: Buffer | string) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
function makeDl(dir: string, { version = "1.0.0-rc.1", manifest, name }: { version?: string; manifest?: Record<string, unknown>; name?: string } = {}) {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  mkdirSync(join(dir, "pkg", "package"), { recursive: true });
  writeFileSync(join(dir, "pkg", "package", "package.json"), JSON.stringify(manifest ?? prepareReleaseManifest(dev, version)));
  mkdirSync(join(dir, "dl"), { recursive: true });
  const tgz = join(dir, "dl", name ?? `opum-ai-core-${version}.tgz`);
  expect(spawnSync("tar", ["-czf", tgz, "-C", join(dir, "pkg"), "package"]).status).toBe(0);
  return { tgz, sha512: sha512Of(readFileSync(tgz)) };
}

test("the credential job's digest check accepts the producer's bytes and refuses changed bytes, a second tgz and a wrong name", () => {
  const run = (dir: string, sha512: string) => spawnSync("bash", [...BASH, VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.0-rc.1", SHA512: sha512 } });
  const good = tmp();
  expect(run(good, makeDl(good).sha512).status).toBe(0);
  const changed = tmp();
  makeDl(changed);
  expect(run(changed, sha512Of("other bytes")).status).toBe(1);
  const second = tmp();
  const two = makeDl(second);
  writeFileSync(join(second, "dl", "extra.tgz"), "x");
  expect(run(second, two.sha512).status).toBe(1);
  const renamed = tmp();
  expect(run(renamed, makeDl(renamed, { name: "opum-ai-core-other.tgz" }).sha512).status).toBe(1);
  const missing = tmp();
  mkdirSync(join(missing, "dl"));
  expect(run(missing, SHA512).status).toBe(1);
  // only absolute /usr/bin tools: a hostile PATH cannot substitute the hash
  expect(VERIFY_RUN).not.toMatch(/(^|[\s|(])(openssl|find|wc|tr)\s/);
});

// --- the plan job's own checks --------------------------------------------------------------------

test("the plan job proves PROVEN == the dispatched SHA that provenance signs, in a real repository", () => {
  const repo = tmp();
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(repo, "f"), "1");
  git("add", "f");
  git("commit", "-q", "-m", "one");
  const head = git("rev-parse", "HEAD").stdout.trim();
  const run = (env: Record<string, string>) => spawnSync("bash", [...BASH, PLAN_HEAD_RUN], { encoding: "utf8", cwd: repo, env: { PATH: process.env.PATH ?? "", HOME: repo, ...env } });
  expect(run({ PROVEN: head, GITHUB_SHA: head }).status).toBe(0);
  expect(run({ PROVEN: head, GITHUB_SHA: SHA }).status).toBe(1); // the dispatched SHA is not the proven one
  expect(run({ PROVEN: SHA, GITHUB_SHA: SHA }).status).toBe(1); // HEAD is not the proven SHA
  expect(run({ PROVEN: head }).status).toBe(1); // GITHUB_SHA absent
});

test("the plan job's verify step re-verifies the bytes and the manifest, and outputs its own digest", () => {
  const work = () => {
    const dir = tmp();
    symlinkSync(join(root, "scripts"), join(dir, "scripts"));
    return dir;
  };
  const run = (dir: string, sha512: string, extra: Record<string, string> = {}) => {
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const r = spawnSync("bash", [...BASH, PLAN_VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.0-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512: sha512, GITHUB_OUTPUT: output, ...extra } });
    return { r, output: readFileSync(output, "utf8") };
  };
  const good = work();
  const built = makeDl(good);
  const ok = run(good, built.sha512);
  expect(ok.r.status, ok.r.stdout + ok.r.stderr).toBe(0);
  expect(ok.output).toBe(`version=1.0.0-rc.1\ntag=release-candidate\nsha512=${built.sha512}\n`);
  const changed = work();
  makeDl(changed);
  const bad = run(changed, sha512Of("other bytes"));
  expect(bad.r.status).toBe(1);
  expect(bad.output).toBe("");
  const second = work();
  const two = makeDl(second);
  writeFileSync(join(second, "dl", "extra.tgz"), "x");
  expect(run(second, two.sha512).r.status).toBe(1);
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const priv = work();
  expect(run(priv, makeDl(priv, { manifest: dev }).sha512).r.status).toBe(1); // still private: fails release mode
  const wrongVersion = work();
  expect(run(wrongVersion, makeDl(wrongVersion, { manifest: prepareReleaseManifest(dev, "1.0.0") }).sha512).r.status).toBe(1);
  const badTag = work();
  expect(run(badTag, makeDl(badTag).sha512, { TAG: "stable" }).r.status).toBe(1);
  const badProven = work();
  expect(run(badProven, makeDl(badProven).sha512, { PROVEN: "x" }).r.status).toBe(1);
});

test("step 0 refuses every run, for real", () => {
  const r = spawnSync("bash", [...BASH, REFUSAL_RUN], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  expect(r.status).toBe(1);
  expect(r.stdout).toContain("::error::the credential job is closed");
});

test("the guard is green with the REAL npm and node under the toolcache, and refuses the same runner with the npm displaced", () => {
  const realNpm = spawnSync("bash", ["-c", "command -v npm"], { encoding: "utf8" }).stdout.trim();
  expect(realNpm, "npm is on PATH").not.toBe("");
  const real = (elsewhere?: "npm") => {
    const dir = tmp();
    const bin = join(dir, "toolcache/node/22.0.0/x64/bin");
    const other = join(dir, "other");
    const temp = join(dir, "temp");
    const cwd = join(dir, "w");
    for (const path of [bin, other, temp, cwd]) mkdirSync(path, { recursive: true });
    writeFileSync(join(temp, ".npmrc"), SETUP_NODE_NPMRC);
    symlinkSync(realNpm, join(elsewhere ? other : bin, "npm"));
    symlinkSync(REAL_NODE, join(bin, "node"));
    return spawnSync("bash", [...BASH, GUARD_RUN], {
      encoding: "utf8",
      cwd,
      env: { PATH: `${elsewhere ? other + ":" : ""}${bin}:${process.env.PATH ?? ""}`, HOME: temp, RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: join(dir, "toolcache"), NPM_CONFIG_USERCONFIG: join(temp, ".npmrc") },
    });
  };
  const ok = real();
  expect(ok.status, ok.stdout + ok.stderr).toBe(0);
  expect(real("npm").status).toBe(1);
});

// --- the tarball is data that steers npm: members and manifest, inline -----------------------------
type Tarball = { manifest?: Record<string, unknown>; extra?: Record<string, string>; entries?: string[]; link?: boolean; cwdPrefix?: boolean; strays?: Record<string, string> };
function rawTarball(dir: string, { manifest, extra = {}, entries = ["package"], link = false, strays = {} }: Tarball = {}) {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const raw = join(dir, "raw");
  mkdirSync(join(raw, "package/dist"), { recursive: true });
  writeFileSync(join(raw, "package/package.json"), JSON.stringify(manifest ?? prepareReleaseManifest(dev, "1.0.0-rc.1")));
  writeFileSync(join(raw, "package/dist/index.js"), "x");
  writeFileSync(join(raw, "package/README.md"), "x");
  for (const [path, body] of Object.entries({ ...extra, ...strays })) {
    mkdirSync(join(raw, path, ".."), { recursive: true });
    writeFileSync(join(raw, path), body);
  }
  if (link) symlinkSync("/etc/passwd", join(raw, "package/link"));
  mkdirSync(join(dir, "dl"), { recursive: true });
  const tgz = join(dir, "dl", "opum-ai-core-1.0.0-rc.1.tgz");
  expect(spawnSync("tar", ["-czf", tgz, "-C", raw, ...entries]).status).toBe(0);
  return sha512Of(readFileSync(tgz));
}

test("the tarball's members and manifest are checked inline before npm sees it: steering publishConfig, stray manifests, links and odd paths refuse", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const rel = prepareReleaseManifest(dev, "1.0.0-rc.1");
  const creds = (setup: Tarball) => {
    const dir = tmp();
    const sha = rawTarball(dir, setup);
    return spawnSync("bash", [...BASH, VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.0-rc.1", SHA512: sha } });
  };
  const green = creds({});
  expect(green.status, green.stdout + green.stderr).toBe(0);
  const reds: Array<[string, Tarball]> = [
    ["an https-proxy publishConfig", { manifest: { ...rel, publishConfig: { access: "public", "https-proxy": "http://attacker.example:3128" } } }],
    ["strict-ssl false in publishConfig", { manifest: { ...rel, publishConfig: { access: "public", "strict-ssl": false } } }],
    ["a ca in publishConfig", { manifest: { ...rel, publishConfig: { access: "public", ca: "x" } } }],
    ["a registry in publishConfig", { manifest: { ...rel, publishConfig: { access: "public", registry: "https://evil.example/" } } }],
    ["publishConfig absent", { manifest: (({ publishConfig: _p, ...rest }) => rest)(rel) as Record<string, unknown> }],
    ["a wrong name", { manifest: { ...rel, name: "@opum-ai/other" } }],
    ["a wrong version", { manifest: { ...rel, version: "1.0.0" } }],
    ["a stray top-level x/package.json", { entries: ["package", "x"], strays: { "x/package.json": '{"publishConfig":{"https-proxy":"http://attacker.example"}}' } }],
    ["two package/package.json entries", { entries: ["package/package.json", "package/package.json", "package/dist"] }],
    ["a symlink member", { link: true }],
    ["a ./ prefixed member", { entries: ["./package"] }],
    ["a nested dotdir member", { extra: { "package/.hidden/..x": "x" } }],
  ];
  for (const [label, setup] of reds) {
    const bad = creds(setup);
    expect(bad.status, `${label}: ${bad.stdout}${bad.stderr}`).toBe(1);
    expect(bad.stdout, label).toContain("::error::");
  }
  // an extra file or a subdirectory in dl/ refuses too
  for (const [label, extraPath] of [["a second file", "dl/other.txt"], ["a subdirectory", "dl/sub/x.tgz"]] as const) {
    const dir = tmp();
    const sha = rawTarball(dir);
    mkdirSync(join(dir, extraPath, ".."), { recursive: true });
    writeFileSync(join(dir, extraPath), "x");
    expect(spawnSync("bash", [...BASH, VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.0-rc.1", SHA512: sha } }).status, label).toBe(1);
  }
  // the plan job applies the same member rule before it reads the manifest
  const plan = (setup: Tarball) => {
    const dir = tmp();
    symlinkSync(join(root, "scripts"), join(dir, "scripts"));
    const sha = rawTarball(dir, setup);
    const output = join(dir, "out");
    writeFileSync(output, "");
    return spawnSync("bash", [...BASH, PLAN_VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.0-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512: sha, GITHUB_OUTPUT: output } });
  };
  const planGreen = plan({});
  expect(planGreen.status, planGreen.stdout + planGreen.stderr).toBe(0);
  for (const label of ["a stray top-level x/package.json", "two package/package.json entries", "a symlink member", "a ./ prefixed member", "a nested dotdir member"]) {
    const setup = reds.find(([l]) => l === label)![1];
    expect(plan(setup).status, `plan: ${label}`).toBe(1);
  }
});
