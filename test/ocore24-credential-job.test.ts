import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { GRAMMAR } from "../scripts/release-plan.mjs";
import { EXPECTED_FILES } from "../scripts/check-package.mjs";
import { isolateNpmEnv } from "../scripts/npm-env.mjs";
import { RELEASE_VERSION, prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import {
  ARMED,
  GUARD_RUN,
  GUARD_PRE_RUN,
  INPUTS_RUN,
  INSTALL_RUN,
  NODE_SHA256,
  NODETAR_NODE_CALL,
  NODETAR_RUN,
  OIDC_NAMES,
  PLAN_HEAD_RUN,
  PLAN_VERIFY_RUN,
  PREFLIGHT_RUN,
  REFUSAL_RUN,
  STAGED_JQ,
  STAGE_RUN,
  TOKEN_RUN,
  TOOLCHAIN_PROOF,
  VERIFY_RUN,
  VERIFY_NODE_RUN,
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
// Every test here drives the real shell by spawning bash and the fake npm (a node process) many times over,
// and the BN1 test performs a real npm install; bun's 5s default is too tight for that work.
setDefaultTimeout(60_000);
const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const verifyText = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const doc = Bun.YAML.parse(text) as any;
const made: string[] = [];
// The proof's last line compares `readlink -f` output against "$npmroot" as written; on macOS /var is a
// symlink to /private/var, so a fixture under the unresolved tmpdir would resolve out of its own prefix.
// Resolve the tmpdir once, so every fixture path is already canonical and the proof still runs verbatim.
const REAL_TMPDIR = realpathSync(tmpdir());
const tmp = () => {
  const dir = mkdtempSync(join(REAL_TMPDIR, "ocore24-"));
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

test("positive control: the real files scan clean, step 0 is removed (ARMED false), and the credential job has the B shape", () => {
  expect(ARMED).toBe(false);
  expect(workflowProblems(text)).toEqual([]);
  expect(Object.keys(doc.jobs)).toEqual(["gate", "package", "candidate", "plan", "publish", "next-step"]);
  const publish = doc.jobs.publish;
  expect(publish["runs-on"]).toBe("ubuntu-latest");
  expect(Object.keys(publish)).toEqual(["name", "needs", "if", "runs-on", "timeout-minutes", "environment", "concurrency", "permissions", "env", "steps"]);
  expect(publish.needs).toEqual(["gate", "package", "plan"]);
  expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
  expect(Object.keys(publish.env).sort()).toEqual(["ARTIFACT_ID", "PLAN_SHA512", "SHA512", "TAG", "VERSION"]);
  // no checkout, no repository file, no node: the whole job's run text, tokenised — every step,
  // including the first (INPUTS_RUN) now that the armed refusal is gone
  expect(publishSteps.some((s) => /checkout/.test(s.uses ?? ""))).toBe(false);
  for (const step of publishSteps) expect(repoCodeProblems(String(step.run ?? "")), step.name).toEqual([]);
  expect(publishSteps[0].run).toBe(INPUTS_RUN);
  expect(publishSteps.some((s) => s.run === REFUSAL_RUN)).toBe(false);
  expect(publishSteps.length).toBe(10);
  // the node-tar parity step is present, opens with the guard, and runs only the one pinned node call
  const nodetarStep = publishSteps.find((s) => s.run === NODETAR_RUN);
  expect(nodetarStep).toBeDefined();
  expect(NODETAR_RUN.startsWith(GUARD_RUN)).toBe(true);
  expect(NODETAR_RUN.includes(NODETAR_NODE_CALL)).toBe(true);
  // id-token: write sits on the credential job and on the candidate (which signs its own
  // attestation), and nowhere else.
  expect(JSON.stringify({ ...doc, jobs: { ...doc.jobs, publish: undefined, candidate: undefined } })).not.toMatch(/id-token/);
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
  // the seam: the shipped file is disarmed and a caller option cannot change that; the armed form is
  // accepted ONLY with the refusal as exactly step 0, and re-adding it to the shipped file is red.
  const REFUSAL_STEP = `      - name: Refuse every release until the route-complete test removes this step (OCORE-24 PR 2)
        shell: bash
        run: |
          echo "::error::the credential job is closed: OCORE-24 PR 2 has not removed this step yet, so nothing can be staged. Nothing was staged."
          exit 1
`;
  const recheck = "      - name: Re-check the values this job received (presence and grammar)";
  const armedText = text.replace("    steps:\n" + recheck, "    steps:\n" + REFUSAL_STEP + recheck);
  expect(armedText).not.toBe(text);
  expect(workflowProblemsWithRoute(armedText, verifyText, { armed: true })).toEqual([]);
  expect(workflowProblemsWithRoute(armedText, verifyText, { armed: false }).join("\n")).toMatch(/live steps|byte for byte/);
  expect(workflowProblemsWithRoute(armedText, verifyText).join("\n")).toMatch(/live steps|byte for byte/);
  expect((workflowProblems as (...args: unknown[]) => string[])(armedText, { route: [], armed: false }).join("\n")).toMatch(/live steps|byte for byte/);
  expect(workflowProblemsWithRoute(text, verifyText, { armed: true }).join("\n")).toMatch(/first step/);
  // a softened or key-extended refusal is refused on the armed side too
  const softened = armedText.replace("          exit 1\n" + recheck, "          exit 0\n" + recheck);
  expect(softened).not.toBe(armedText);
  expect(workflowProblemsWithRoute(softened, verifyText, { armed: true }).join("\n")).toMatch(/first step/);
  const extraKey = armedText.replace(
    '        shell: bash\n        run: |\n          echo "::error::the credential job is closed',
    '        shell: bash\n        continue-on-error: true\n        run: |\n          echo "::error::the credential job is closed',
  );
  expect(extraKey).not.toBe(armedText);
  expect(workflowProblemsWithRoute(extraKey, verifyText, { armed: true }).join("\n")).toMatch(/first step|continue-on-error/);
});

// --- the static rules, each red ------------------------------------------------------------------

test("each credential-job rule goes red when its line is mutated", () => {
  const GUARD_BLOCK = GUARD_RUN.split("\n").map((l) => (l === "" ? "" : "          " + l)).join("\n").trimEnd();
  const GUARD_PRE_BLOCK = GUARD_PRE_RUN.split("\n").map((l) => (l === "" ? "" : "          " + l)).join("\n").trimEnd();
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
    ["the toolchain node hash pin changed", inPublish((j) => must(j, "cuIdSZfN8dG0BGoC0thVal765tHXNNB3Z0vGseg6EX4=", `${"A".repeat(43)}=`)), /byte for byte|sha256 mismatch/],
    ["the npm 12.2.3 integrity pin changed", inPublish((j) => must(j, "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==", `sha512-${"B".repeat(86)}==`)), /byte for byte|sha512 mismatch/],
    ["the npm fetch pin loosened", inPublish((j) => must(j, "/usr/bin/curl -sS --proto =https", "/usr/bin/curl -sSL")), /byte for byte/],
    ["the stage digest recheck removed", inPublish((j) => must(j, '          [[ "$got" == "$SHA512" ]] || { echo "::error::the tarball bytes changed since verification (sha512 mismatch immediately before publish); refusing. Nothing was staged."; exit 1; }\n', "")), /byte for byte/],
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
    // fleet finding 4: scalar permissions, workflow-level env/defaults, unpinned inputs, quote-split names
    ["workflow-level permissions as a scalar", must(text, "permissions:\n  contents: read\n\njobs:", "permissions: write-all\n\njobs:"), /workflow-level permissions/],
    ["a job-level permissions scalar", must(text, "    permissions:\n      contents: read\n    steps:\n      - name: Print the verify dispatch", "    permissions: write-all\n    steps:\n      - name: Print the verify dispatch"), /not a mapping of scope to level/],
    ["a job-level empty permissions scalar", must(text, "    permissions:\n      contents: read\n    steps:\n      - name: Print the verify dispatch", '    permissions: ""\n    steps:\n      - name: Print the verify dispatch'), /not a mapping of scope to level/],
    ["a workflow-level env", must(text, "\njobs:\n", "\nenv:\n  X: y\n\njobs:\n"), /workflow-level env/],
    ["workflow-level defaults", must(text, "\njobs:\n", "\ndefaults:\n  run:\n    shell: bash\n\njobs:\n"), /workflow-level defaults/],
    ["an extra defaulted stage input", must(text, "  workflow_dispatch:\n    inputs:\n", "  workflow_dispatch:\n    inputs:\n      stage:\n        type: boolean\n        default: true\n"), /workflow_dispatch inputs are not exactly/],
    ["the tag default changed", must(text, "        default: release-candidate\n", "        default: latest\n"), /workflow_dispatch inputs are not exactly/],
    ["version no longer required", must(text, "        required: true\n", "        required: false\n"), /workflow_dispatch inputs are not exactly/],
    ["a quote-split BASH_ENV in a job env", must(text, "  next-step:\n    name:", '  next-step:\n    env:\n      BASH_"ENV": /tmp/x\n    name:'), /quote-split spellings included/],
    ["a quote-split BASH_ENV in a run body", must(text, '            echo "Staged $VERSION.', '          export BASH_"ENV"=/tmp/x\n            echo "Staged $VERSION.'), /quote-split spellings included/],
    // the runtime guards, each removed
    ["the guard step removed", inPublish((j) => must(j, "      - name: Guard before the token -- refuse a code-running variable, a committed .npmrc or a foreign npm config (no secret in this step)\n        shell: bash\n        run: |\n" + GUARD_BLOCK + "\n", "")), /live steps|secretless guard|step 6/],
    ["the node identity step removed", inPublish((j) => j.replace(/      - name: Verify the pinned node binary[\s\S]*?\n      - name: Install the exact npm pin/, "\n      - name: Install the exact npm pin")), /live steps|identity/],
    ["the guard missing from the token step", inPublish((j) => { const at = j.indexOf("        run: |\n" + GUARD_BLOCK + "\n          token="); return j.slice(0, at) + "        run: |\n          token=" + j.slice(at + ("        run: |\n" + GUARD_BLOCK + "\n          token=").length); }), /byte for byte/],
    ["the guard missing from the install step", inPublish((j) => must(j, "run: |\n" + GUARD_PRE_BLOCK + '\n          /usr/bin/curl -sS --proto =https', 'run: |\n          /usr/bin/curl -sS --proto =https')), /byte for byte/],
    ["`test ! -e .npmrc` removed", inPublish((j) => noGuard(j).length ? j.split("          test ! -e .npmrc\n").join("") : j), /byte for byte/],
    ["the toolcache pin removed", inPublish((j) => j.split('"$RUNNER_TOOL_CACHE"/node/*) ;;').join("*) ;;")), /byte for byte/],
    ["the userconfig contents check removed", inPublish((j) => j.split('          [ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\n').join("")), /byte for byte/],
    ["the globalconfig check removed", inPublish((j) => j.split(' && [ ! -e "$globalconfig" ]').join("")), /byte for byte/],
    ["ENV dropped from the refused list", inPublish((j) => j.split("for name in BASH_ENV ENV NODE_OPTIONS LD_PRELOAD").join("for name in BASH_ENV NODE_OPTIONS LD_PRELOAD")), /byte for byte/],
    ["LD_AUDIT dropped from the refused list", inPublish((j) => j.split("LD_LIBRARY_PATH LD_AUDIT; do").join("LD_LIBRARY_PATH; do")), /byte for byte/],
    ["the project-root pin removed", inPublish((j) => j.split('[ "$("${clean[@]}" "$npm" prefix)" = "$PWD" ] || { echo "::error::the npm project root is not the empty workspace; refusing. Nothing was staged."; exit 1; }\n          ').join("")), /byte for byte/],
    ["the member-list check removed", inPublish((j) => must(j, "          [ \"$(/usr/bin/grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]", "          true # [ \"$(/usr/bin/grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]")), /byte for byte/],
    ["the publishConfig rule loosened", inPublish((j) => must(j, ".publishConfig == {\"access\": \"public\"}", "(.publishConfig | type) == \"object\"")), /byte for byte/],
    // the node-tar parity and the manifest-key (tag) rule
    ["the node-tar parity step removed", inPublish((j) => j.replace(/      - name: Refuse unless npm's node-tar[\s\S]*?\n      - name: Guard before the token/, "\n      - name: Guard before the token")), /live steps|node-tar parity/],
    ["the node-tar strict listing softened", inPublish((j) => must(j, "strict:true", "strict:false")), /byte for byte/],
    ["the node-tar member compare removed", inPublish((j) => must(j, '[ "$gnu" = "$(<"$members")" ]', 'true')), /byte for byte/],
    ["the exact .bin diff line softened", inPublish((j) => must(j, '[ "$out" = "Only in $npmroot/node_modules: .bin" ]', "true")), /byte for byte/],
    ["the nine bin names loosened", inPublish((j) => must(j, "arborist cssesc installed-package-contents node-gyp node-which nopt pacote qrcode-terminal semver ", "arborist ")), /byte for byte/],
    ["--no-dereference dropped from the proof", inPublish((j) => must(j, "/usr/bin/diff -r --no-dereference", "/usr/bin/diff -r")), /byte for byte/],
    ["the tag rule loosed", inPublish((j) => must(j, '(has("tag")|not)', 'true')), /byte for byte/],
    ["the node-tar node call replaced", inPublish((j) => must(j, '"$node" -e ', '"$node" -p ')), /byte for byte|runs node/],
    ["the dl listing pin loosened", inPublish((j) => must(j, "/usr/bin/find dl -mindepth 1", "/usr/bin/find dl -name '*.tgz'")), /byte for byte/],
    ["package-manager-cache dropped from publish's setup-node", inPublish((j) => must(j, "          package-manager-cache: false\n", "")), /with: is not exactly/],
    ["package-manager-cache dropped from plan's setup-node", inPlan((j) => must(j, "          package-manager-cache: false\n", "")), /with: is not exactly/],
    ["the plan job's member-list check removed", inPlan((j) => must(j, "          [ \"$(grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]", "          true # [ \"$(grep -cx 'package/package.json' <<< \"$names\")\" = 1 ]")), /plan step 5 run text/],
    ["env -i dropped from the stage call", inPublish((j) => must(j, '          /usr/bin/env -i "PATH=$bin:/usr/bin:/bin" "HOME=$HOME" "NPM_CONFIG_USERCONFIG=$RUNNER_TEMP/.npmrc" "NODE_AUTH_TOKEN=$NODE_AUTH_TOKEN" "ACTIONS_ID', '          "ACTIONS_ID')), /byte for byte|outside the four pinned/],
    ["an extra name on the stage call's allowlist", inPublish((j) => must(j, '"RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT"', '"RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT" "NODE_OPTIONS=$NODE_OPTIONS"')), /byte for byte|NODE_OPTIONS/],
    ["the skip-check filter softened", inPublish((j) => must(j, "(any(.[]; .version == $v) | not)", "(any(.[]; .version == $v) | not) or true")), /byte for byte/],
    ["the skip-check dropped", inPublish((j) => must(j, " staged.json > /dev/null ||", " staged.json > /dev/null; true ||")), /byte for byte/],
    // needs, permissions, ids, duplicates
    ["publish not needing the gate", inPublish((j) => must(j, "needs: [gate, package, plan]", "needs: [package, plan]")), /need exactly gate, package and plan/],
    ["publish not needing the plan job", inPublish((j) => must(j, "needs: [gate, package, plan]", "needs: [gate, package]")), /need exactly gate, package and plan/],
    ["id-token on the plan job", inPlan((j) => must(j, "      actions: read\n", "      actions: read\n      id-token: write\n")), /id-token|permission/],
    ["id-token missing from publish", inPublish((j) => must(j, "      id-token: write\n", "")), /permissions are not exactly/],
    ["actions: write on publish", inPublish((j) => must(j, "      id-token: write\n", "      id-token: write\n      actions: write\n")), /permission/],
    ["a secret in the plan job", inPlan((j) => must(j, "          GH_TOKEN: ${{ github.token }}", "          GH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}")), /secret/],
    ["an environment on the plan job", inPlan((j) => must(j, "    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest\n    environment: npm-release\n")), /environment|keys/],
    ["a duplicate steps key in publish", inPublish((j) => must(j, "    steps:\n      - name: Re-check", "    steps: []\n    steps:\n      - name: Re-check")), /duplicate key steps/],
    ["a << merge key in publish", inPublish((j) => must(j, "    env:\n      VERSION:", "    <<: {x: y}\n    env:\n      VERSION:")), /merge key/],
    // the plan job: the preflight, PROVEN == GITHUB_SHA, the inputs
    ["the preflight removed from the plan job", inPlan((j) => j.replace(/      - name: Preflight[\s\S]*$/, "\n")), /plan job has 6 live steps|plan step 7/],
    ["the PROVEN == GITHUB_SHA proof removed", inPlan((j) => must(j, '          test "$PROVEN" = "$GITHUB_SHA"\n', "")), /plan step 2 run text/],
    ["the plan job's digest comparison removed", inPlan((j) => must(j, '          [[ "$got" == "$SHA512" ]] || { echo "::error::the downloaded tarball is not the package job\'s bytes (sha512 mismatch)"; exit 1; }\n', "")), /plan step 5 run text/],
    ["the plan job's outputs from an input", inPlan((j) => must(j, "tag: ${{ steps.verify.outputs.tag }}", "tag: ${{ inputs.tag }}")), /plan job outputs/],
    ["the plan job downloading by name", inPlan((j) => must(j, "          artifact-ids: ${{ needs.package.outputs.artifact_id }}\n", "          name: opum-core-release-tarball\n")), /with: is not exactly/],
    ["the package job exporting no artifact id", must(text, "      artifact_id: ${{ steps.upload.outputs.artifact-id }}\n", ""), /artifact_id/],
    // the first live step is scanned for repository code now that the armed refusal is gone: with
    // ARMED=false an inherited first-step exemption would let this through silently.
    ["a repository invocation planted in the first live step", inPublish((j) => must(j, "          [[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]]", "          node scripts/evil.mjs\n          [[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]]")), /runs node|names the script/],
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
    ["a quote-split node", "no''de x\n", /runs node/],
    ["a quote-split node with double quotes", 'no""de -e x\n', /runs node/],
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
    // the ONE node call the job may make, and only byte for byte: any other node/bun/script refuses
    ['the node call without its pinned script', '"$node" -e "x"\n', /runs node/],
    ["a node that runs a repository script", '"$node" -e \'require("./scripts/x.mjs")\'\n', /runs node|script/],
    ["the pinned call with one changed byte", NODETAR_NODE_CALL.replace("strict:true", "strict:false") + "\n", /runs node/],
  ];
  for (const [label, run, re] of reds) expect(repoCodeProblems(run).join("\n"), label).toMatch(re);
  for (const step of publishSteps) expect(repoCodeProblems(String(step.run ?? "")), String(step.name)).toEqual([]);
  expect(repoCodeProblems(INSTALL_RUN)).toEqual([]);
  expect(repoCodeProblems(TOKEN_RUN)).toEqual([]);
  expect(repoCodeProblems(STAGE_RUN)).toEqual([]);
  expect(repoCodeProblems(NODETAR_RUN)).toEqual([]);
});

// --- the shell the credential job runs, run for real ----------------------------------------------
const SETUP_NODE_NPMRC = "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false";
const REAL_NODE = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
// The host runtimes this suite MUST NOT corrupt. In this fleet they were overwritten by the 27-byte
// `exit 0` stub that a credential test writes into a fake toolcache through a symlink to the host
// binary. So: refuse to start if either host runtime already looks stubbed (<4 KiB), assert after the
// suite that neither changed, and give every fixture a COPY of the node (never a symlink to the host).
const HOST_BUN = process.execPath;
const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
for (const p of [REAL_NODE, HOST_BUN]) {
  if (statSync(p).size < 4096) throw new Error(`host runtime ${p} is under 4 KiB — refusing to run: it looks like the exit-0 stub, not a real binary`);
}
const HOST_HASHES = { node: sha256File(REAL_NODE), bun: sha256File(HOST_BUN) };
const NODE_COPY_DIR = mkdtempSync(join(REAL_TMPDIR, "ocore24-nodecopy-"));
const NODE_COPY = join(NODE_COPY_DIR, "node");
copyFileSync(REAL_NODE, NODE_COPY);
chmodSync(NODE_COPY, 0o755);
// assert after EVERY test that neither host runtime changed (naming the path), and clean the copy once
afterEach(() => {
  if (sha256File(REAL_NODE) !== HOST_HASHES.node) throw new Error(`HOST NODE WAS MODIFIED during the run: ${REAL_NODE}`);
  if (sha256File(HOST_BUN) !== HOST_HASHES.bun) throw new Error(`HOST BUN WAS MODIFIED during the run: ${HOST_BUN}`);
});
afterAll(() => rmSync(NODE_COPY_DIR, { recursive: true, force: true }));

// B2: the two pins TOOLCHAIN_PROOF checks, and helpers to set up the toolchain a step expects.
const NODE_PIN = NODE_SHA256;
const NPM_PIN = "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
const NODE_B64 = createHash("sha256").update(readFileSync(REAL_NODE)).digest("base64");
/** Rewrite a step that carries TOOLCHAIN_PROOF so its node hash pin matches this host's node. */
const withNodePin = (run: string) => run.split(NODE_PIN).join(NODE_B64);
/**
 * OCORE-68 (DEC-331 G1): the guaranteed-wrong node hash, the same value the scanner mutation and
 * the install step's wrong-node case already use. The release package job runs under setup-node's
 * 22.24.0 linux-x64 node, whose sha256 IS NODE_PIN, so there the host node's hash equals the pin
 * and a wrong-node control that kept NODE_PIN would accept the host node. Each wrong-node control
 * replaces its step's node pin with this value, so it refuses for the node sha256 reason in either
 * environment: host node equal to the pin (the release job) or differing from it (main CI).
 */
const WRONG_NODE_HASH = `${"A".repeat(43)}=`;
/** The wrong-node controls: each guarded step with its node hash pin replaced by the guaranteed-wrong hash. */
const WRONG_NODE_VERIFY_RUN = VERIFY_NODE_RUN.split(NODE_PIN).join(WRONG_NODE_HASH);
const WRONG_NODE_TOKEN_RUN = TOKEN_RUN.split(NODE_PIN).join(WRONG_NODE_HASH);
const WRONG_NODE_NODETAR_RUN = NODETAR_RUN.split(NODE_PIN).join(WRONG_NODE_HASH);
/**
 * Fleet finding 6: the proof re-verifies the sha512 of the copy it extracts, so a fixture that installs
 * the fake toolchain must pin that fake's sha512 too. The real-tarball fixtures keep the true NPM_PIN.
 */
const withPins = (run: string) => withNodePin(run).split(NPM_PIN).join(`sha512-${createHash("sha512").update(fakeToolchainBytes()).digest("base64")}`);
/** The guarded steps as the fixtures run them: both pins match the fixture's copied node and fake toolchain. Built in beforeAll, after every helper is initialized. */
let GUARD_STEP: string;
let TOKEN_STEP: string;
beforeAll(() => {
  GUARD_STEP = withPins(GUARD_RUN);
  TOKEN_STEP = withPins(TOKEN_RUN);
});
/** The nine bin links arborist reify creates for npm 12.2.3's bundled bins; the fixture reproduces them exactly (BN1). */
const BIN_TARGETS: Record<string, string> = {
  arborist: "../@npmcli/arborist/bin/index.js",
  cssesc: "../cssesc/bin/cssesc",
  "installed-package-contents": "../@npmcli/installed-package-contents/bin/index.js",
  "node-gyp": "../node-gyp/bin/node-gyp.js",
  "node-which": "../which/bin/which.js",
  nopt: "../nopt/bin/nopt.js",
  pacote: "../pacote/bin/index.js",
  "qrcode-terminal": "../qrcode-terminal/bin/qrcode-terminal.js",
  semver: "../semver/bin/semver.js",
};
/** A small but VALID gzip tarball (a package/ tree) carrying npm's bin-link targets, so the proof's only difference is .bin. */
function makeToolchainTgz(dest: string): void {
  const pkg = Buffer.concat([
    tarEntry({ name: "package/package.json" }, Buffer.from('{"name":"fake-npm","version":"12.2.3"}')),
    tarEntry({ name: "package/bin/npm-cli.js" }, Buffer.from(FAKE_NPM)),
    tarEntry({ name: "package/lib/x.js" }, Buffer.from("x")),
    ...Object.values(BIN_TARGETS).map((target) => tarEntry({ name: "package/node_modules/" + target.replace(/^\.\.\//, "") }, Buffer.from("x"))),
    endBlocks(),
  ]);
  writeFileSync(dest, gzipSync(pkg));
}
function extractTgz(tgz: string, dest: string): number {
  mkdirSync(dest, { recursive: true });
  return spawnSync("/usr/bin/tar", ["-xzf", tgz, "--strip-components=1", "-C", dest], { encoding: "utf8" }).status ?? 1;
}
/** Create npm's nine bin links inside the installed tree, exactly as arborist reify does (BN1). */
function linkBins(npmroot: string): void {
  const dir = join(npmroot, "node_modules", ".bin");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [name, target] of Object.entries(BIN_TARGETS)) symlinkSync(target, join(dir, name));
}
/** Set up the B2 toolchain a step expects: the verified tgz at RUNNER_TEMP, its extraction at the installed npm root, and npm's bin links. */
function installToolchain(temp: string, bin: string, tgz: Buffer): void {
  const tgzPath = join(temp, "npm-12.2.3.tgz");
  writeFileSync(tgzPath, tgz);
  const npmroot = join(bin, "..", "lib", "node_modules", "npm");
  rmSync(npmroot, { recursive: true, force: true });
  if (extractTgz(tgzPath, npmroot) !== 0) throw new Error("could not extract the toolchain tgz");
  chmodSync(join(npmroot, "bin", "npm-cli.js"), 0o755);
  linkBins(npmroot);
}
/** One deterministic fake toolchain for the whole file, so its sha512 can be pinned into the step text. */
let fakeToolchainCache: Buffer | null = null;
function fakeToolchainBytes(): Buffer {
  if (fakeToolchainCache === null) {
    const d = tmp();
    const f = join(d, "t.tgz");
    makeToolchainTgz(f);
    fakeToolchainCache = readFileSync(f);
  }
  return fakeToolchainCache;
}
/** B1: fetch the REAL npm 12.2.3 tarball (verified against NPM_PIN) for the node-tar step, and extract it once for direct probes. */
let realNpmTgz: Buffer | null = null;
let realNpmPkg: string | null = null;
async function ensureRealNpmTgz(): Promise<Buffer> {
  if (realNpmTgz) return realNpmTgz;
  const res = await fetch("https://registry.npmjs.org/npm/-/npm-12.2.3.tgz");
  if (!res.ok) throw new Error(`could not fetch npm 12.2.3 (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (`sha512-${createHash("sha512").update(buf).digest("base64")}` !== NPM_PIN) throw new Error("the fetched npm 12.2.3 tarball is not the pinned bytes");
  const dir = mkdtempSync(join(REAL_TMPDIR, "ocore24-realmnpm-"));
  made.push(dir);
  const tgzf = join(dir, "npm.tgz");
  writeFileSync(tgzf, buf);
  if (extractTgz(tgzf, join(dir, "pkg")) !== 0) throw new Error("could not extract the real npm tarball");
  realNpmPkg = join(dir, "pkg");
  realNpmTgz = buf;
  return buf;
}
/** N4: what pacote (from the real npm tree) reads from a tarball — a direct probe, since the step refuses a bad member set before it calls pacote. */
const PACOTE_PROBE = 'const a=process.argv.slice(1);const path=require("path");const pacote=require(path.join(a[1],"node_modules/pacote"));(async()=>{const m=await pacote.manifest("file:"+path.resolve(a[0]),{fullMetadata:true,fullReadJson:true,cache:path.join(a[1],"npmcache")});console.log(JSON.stringify({ok:true,manifest:{name:m.name,version:m.version,publishConfig:m.publishConfig,tag:m.tag}}))})().catch(e=>{console.log(JSON.stringify({ok:false,error:String(e.message||e)}))})';
function pacoteRead(bytes: Buffer, npmRoot: string): { ok: boolean; manifest?: any; error?: string } {
  const dir = tmp();
  const f = join(dir, "pkg.tgz");
  writeFileSync(f, bytes);
  const r = spawnSync(REAL_NODE, ["-e", PACOTE_PROBE, "--", f, npmRoot], { encoding: "utf8", env: { ...process.env, HOME: dir } });
  const last = (r.stdout || "").trim().split("\n").pop() ?? "";
  try { return JSON.parse(last); } catch { return { ok: false, error: "probe failed: " + (r.stdout + r.stderr) }; }
}
// A fake npm (a node script, so it adds no variables of its own) that logs the args and the exact environment it was given.
// Its helper files live OUTSIDE the installed npm tree: TOOLCHAIN_PROOF demands that $npmroot be exactly the verified
// tarball plus node_modules/.bin, so a calls log or a staged.json written under $npmroot would be refused as a tampered tree.
const FAKE_NPM = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const d = path.resolve(__dirname, "..", "..", "..", "ocore24-fixture"), a = process.argv.slice(2);
fs.mkdirSync(d, { recursive: true });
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
type Setup = { env?: Record<string, string>; before?: (ctx: { dir: string; bin: string; realBin: string; temp: string; cwd: string; fixture: string }) => void; npmrc?: string; elsewhere?: "npm" | "node"; cwdFiles?: Record<string, string>; physicalBin?: boolean };
/** A runner as the credential job expects: npm and node under $RUNNER_TOOL_CACHE/node, setup-node's .npmrc in RUNNER_TEMP, an EMPTY workspace as cwd. */
function runner(run: string, { env = {}, before = () => {}, npmrc = SETUP_NODE_NPMRC, elsewhere, physicalBin }: Setup = {}) {
  const dir = tmp();
  const temp = join(dir, "runner-temp");
  const cache = join(dir, "toolcache");
  const bin = join(cache, "node", "22.0.0", "x64", "bin");
  // physicalBin: the toolcache lives elsewhere and $bin is a SYMLINK to it, so the lexical "$bin/.."
  // and the physical parent differ. The guard must prove the physical tree and every step must load
  // from the proven root, never from node's textual path.resolve of "$bin/..".
  const realBin = physicalBin ? join(dir, "elsewhere", "bin") : bin;
  const other = join(dir, "other-bin");
  const cwd = join(dir, "workspace");
  for (const path of [temp, realBin, other, cwd]) mkdirSync(path, { recursive: true });
  writeFileSync(join(temp, ".npmrc"), npmrc, { flag: "wx" });
  const npmroot = join(realBin, "..", "lib", "node_modules", "npm");
  const npmbin = join(npmroot, "bin");
  const npmCli = join(npmbin, "npm-cli.js");
  // The fake npm's helper files and its call log live here, beside the toolcache node and OUTSIDE $npmroot (see FAKE_NPM).
  const fixture = resolve(realBin, "..", "lib", "ocore24-fixture");
  mkdirSync(fixture, { recursive: true });
  installToolchain(temp, realBin, fakeToolchainBytes());
  for (const [where, name] of [[elsewhere === "npm" ? other : realBin, "npm"], [elsewhere === "node" ? other : realBin, "node"]] as const) {
    if (name === "npm") symlinkSync(npmCli, join(where, "npm"));
    else linkSync(NODE_COPY, join(where, "node"));
  }
  if (physicalBin) {
    mkdirSync(join(cache, "node", "22.0.0", "x64"), { recursive: true });
    symlinkSync(realBin, bin);
  }
  // the fake npm lives at the installed npm root; the toolcache bin holds a symlink to its npm-cli.js, as a real install does
  before({ dir, bin, realBin, temp, cwd, fixture });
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
      VERSION: "1.0.3-rc.1",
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
  const calls = existsSync(join(fixture, "calls.jsonl")) ? readFileSync(join(fixture, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; env: Record<string, string> }) : [];
  return { dir, bin, temp, cwd, fixture, result, calls };
}
// macOS adds __CF_USER_TEXT_ENCODING to every process it starts; it is not something the step passed.
const names = (env: Record<string, string>) => Object.keys(env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort();
const out = (r: { result: { stdout: string; stderr: string } }) => r.result.stdout + r.result.stderr;
const stageCalls = (r: ReturnType<typeof runner>, verb: string) => r.calls.filter((c) => c.args[0] === "stage" && c.args[1] === verb && c.args[2] !== "--help");

test("the guard accepts a clean runner and refuses each code-running variable, .npmrc and foreign npm config, proved both ways", () => {
  const clean = runner(GUARD_STEP);
  expect(clean.result.status, out(clean)).toBe(0);
  // A third element names the refusal this red must reach. Without it a red can pass on any earlier
  // refusal — before rev 7 the polluted toolchain tree refused all five helper-file reds below.
  const reds: Array<[string, Setup, string?]> = [
    ["BASH_ENV", { env: { BASH_ENV: "/dev/null" } }],
    ["BASH_ENV set but empty", { env: { BASH_ENV: "" } }],
    ["ENV", { env: { ENV: "/dev/null" } }],
    ["NODE_OPTIONS", { env: { NODE_OPTIONS: "--require /dev/null" } }],
    ["LD_PRELOAD", { env: { LD_PRELOAD: "/tmp/x.so" } }],
    ["LD_LIBRARY_PATH", { env: { LD_LIBRARY_PATH: "/tmp" } }],
    ["LD_AUDIT", { env: { LD_AUDIT: "/tmp/a.so" } }],
    ["a project root other than the workspace (an ancestor package.json)", { before: ({ fixture }) => writeFileSync(join(fixture, "prefix"), "/home/runner/work", { flag: "wx" }) }, "the npm project root is not the empty workspace"],
    ["NODE_OPTIONS set but empty", { env: { NODE_OPTIONS: "" } }],
    ["a .npmrc in the workspace", { before: ({ cwd }) => writeFileSync(join(cwd, ".npmrc"), "registry=https://evil.example/\n") }],
    ["a dangling .npmrc symlink", { before: ({ cwd }) => symlinkSync(join(cwd, "absent-target"), join(cwd, ".npmrc")) }],
    ["a .npmrc directory", { before: ({ cwd }) => mkdirSync(join(cwd, ".npmrc")) }],
    ["a foreign NPM_CONFIG_USERCONFIG", { env: { NPM_CONFIG_USERCONFIG: "/tmp/other.npmrc" } }],
    ["npm reporting another userconfig", { before: ({ fixture }) => writeFileSync(join(fixture, "userconfig"), "/home/runner/.npmrc", { flag: "wx" }) }, "the npm userconfig is not setup-node's file"],
    ["setup-node's file with an extra registry line", { npmrc: SETUP_NODE_NPMRC + "\n@opum-ai:registry=https://evil.example/" }],
    ["setup-node's file with another registry", { npmrc: SETUP_NODE_NPMRC.replace("registry=https://registry.npmjs.org/", "registry=https://evil.example/") }],
    ["setup-node's file with always-auth true", { npmrc: SETUP_NODE_NPMRC.replace("always-auth=false", "always-auth=true") }],
    ["setup-node's file with a proxy line", { npmrc: "proxy=http://evil.example:3128/\n" + SETUP_NODE_NPMRC }],
    ["npm reporting a non-default globalconfig", { before: ({ fixture }) => writeFileSync(join(fixture, "globalconfig"), "/etc/npmrc", { flag: "wx" }) }, "an npm globalconfig or builtin npmrc is in effect"],
    ["a globalconfig file that exists", { before: ({ fixture }) => { mkdirSync(join(fixture, "g/etc"), { recursive: true }); writeFileSync(join(fixture, "g/etc/npmrc"), "registry=https://evil.example/\n", { flag: "wx" }); } }, "an npm globalconfig or builtin npmrc is in effect"],
    ["a builtin npmrc beside npm", { before: ({ bin }) => { mkdirSync(join(bin, "../lib/node_modules/npm"), { recursive: true }); writeFileSync(join(bin, "../lib/node_modules/npm/npmrc"), "registry=https://evil.example/\n", { flag: "wx" }); } }],
    ["an npm outside the toolcache first on PATH", { elsewhere: "npm" }],
    ["a node outside the toolcache first on PATH", { elsewhere: "node" }],
  ];
  for (const [label, setup, message] of reds) {
    const bad = runner(GUARD_STEP, setup);
    expect(bad.result.status, `${label}: ${out(bad)}`).toBe(1);
    expect(bad.result.stdout, label).toContain("::error::");
    if (message) expect(bad.result.stdout, label).toContain(message);
  }
});

test("BASH_ENV is sourced before a step's first line, so the secretless guard step is what keeps it from the token", () => {
  const marker = join(tmp(), "sourced");
  const hook = join(tmp(), "hook.sh");
  writeFileSync(hook, `touch ${marker}\n`);
  const bad = runner(GUARD_STEP, { env: { BASH_ENV: hook } });
  expect(bad.result.status).toBe(1);
  expect(existsSync(marker)).toBe(true);
  const guardStep = publishSteps.find((s) => s.run === GUARD_RUN);
  expect(guardStep).toBeDefined();
  expect(Object.keys(guardStep).sort()).toEqual(["name", "run", "shell"]);
});

test("the token step: the allowlist reaches npm exactly, and an injected NODE_OPTIONS, npm_config_registry, HTTPS_PROXY or LD_PRELOAD never does", () => {
  const green = runner(TOKEN_STEP);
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
  const noisy = runner(TOKEN_STEP, { env: hostile });
  expect(noisy.result.status, out(noisy)).toBe(0);
  expect(names(stageCalls(noisy, "list")[0]!.env)).toEqual(["HOME", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "PATH"]);
  for (const name of Object.keys(hostile)) for (const call of noisy.calls) expect(call.env[name], name).toBeUndefined();
  for (const [name, value] of [["NODE_OPTIONS", "--require /tmp/x.js"], ["BASH_ENV", "/dev/null"], ["ENV", "/dev/null"], ["LD_PRELOAD", "/tmp/x.so"], ["LD_LIBRARY_PATH", "/tmp"], ["LD_AUDIT", "/tmp/a.so"]] as const) {
    const bad = runner(TOKEN_STEP, { env: { [name]: value } });
    expect(bad.result.status, name).toBe(1);
    expect(bad.calls.length, `${name}: npm must never run`).toBe(0);
  }
});

test("the stage step: npm gets the exact provenance allowlist and the pinned arguments, and a tampered tarball refuses before publish", () => {
  const hostile = { NODE_OPTIONS_X: "1", npm_config_registry: "https://evil.example/", HTTPS_PROXY: "http://evil.example:3128", GITHUB_TOKEN: "ghs_dummy", GH_TOKEN: "ghs_dummy", ACTIONS_RUNTIME_TOKEN: "rt", ACTIONS_CACHE_URL: "https://x" };
  const bytes = Buffer.from("dummy-release-tarball-bytes");
  const sha = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const ftg = fakeToolchainBytes();
  const stageRun = withPins(STAGE_RUN);
  const withTar = (extra: Record<string, string> = {}, body: Buffer = bytes, tamperTree = false) => ({
    env: { ...hostile, SHA512: sha, ...extra },
    before: (ctx: { bin: string; temp: string; cwd: string }) => {
      installToolchain(ctx.temp, ctx.bin, ftg);
      if (tamperTree) writeFileSync(join(ctx.bin, "..", "lib", "node_modules", "npm", "EXTRA.js"), "x");
      mkdirSync(join(ctx.cwd, "dl"), { recursive: true });
      writeFileSync(join(ctx.cwd, "dl/opum-ai-core-1.0.3-rc.1.tgz"), body);
    },
  });
  const green = runner(stageRun, withTar());
  expect(green.result.status, out(green)).toBe(0);
  const publishes = stageCalls(green, "publish");
  expect(publishes.length).toBe(1);
  expect(publishes[0]!.args).toEqual(["stage", "publish", "./dl/opum-ai-core-1.0.3-rc.1.tgz", "--provenance", "--access", "public", "--ignore-scripts", "--tag", "release-candidate", ...REG.split(" ")]);
  expect(names(publishes[0]!.env)).toEqual(["HOME", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG", "PATH", ...OIDC_NAMES].sort());
  for (const name of Object.keys(hostile)) expect(publishes[0]!.env[name], name).toBeUndefined();
  // B2: the toolchain tree must still be the verified npm contents (a stray file refuses before publish)
  const badTree = runner(stageRun, withTar({}, bytes, true));
  expect(badTree.result.status).toBe(1);
  expect(badTree.result.stdout).toContain("toolchain tree");
  expect(stageCalls(badTree, "publish").length).toBe(0);
  // the digest is re-checked immediately before publish: tampered bytes refuse, and npm never runs
  const tampered = runner(stageRun, withTar({}, Buffer.from("tampered bytes")));
  expect(tampered.result.status).toBe(1);
  expect(tampered.result.stdout).toContain("changed since verification");
  expect(stageCalls(tampered, "publish").length).toBe(0);
  for (const [name, value] of [["NODE_OPTIONS", "--require /tmp/x.js"], ["BASH_ENV", "/dev/null"], ["ENV", "/dev/null"], ["LD_PRELOAD", "/tmp/x.so"], ["LD_LIBRARY_PATH", "/tmp"], ["LD_AUDIT", "/tmp/a.so"]] as const) {
    const bad = runner(stageRun, withTar({ [name]: value }));
    expect(bad.result.status, name).toBe(1);
    expect(bad.calls.length, name).toBe(0);
  }
});

test("the install step hash-verifies the pinned node and npm 12.2.3 tree before use, and refuses a wrong node, wrong bytes, a tampered tree or an npm without `npm stage`", () => {
  // Offline: rewrite the pinned node hash to this host's node, and the fetched npm tarball to a local VALID
  // tgz (and its integrity pin to that tgz). The pinned step's own bytes are held by the scanner.
  const ftg = fakeToolchainBytes();
  const npmTgz = join(tmp(), "npm-12.2.3.tgz");
  writeFileSync(npmTgz, ftg);
  const npmSha = `sha512-${createHash("sha512").update(ftg).digest("base64")}`;
  const CURL = `/usr/bin/curl -sS --proto =https -o "$RUNNER_TEMP/npm-12.2.3.tgz" 'https://registry.npmjs.org/npm/-/npm-12.2.3.tgz'`;
  const greenRun = withPins(INSTALL_RUN).replace(CURL, `cp '${npmTgz}' "$RUNNER_TEMP/npm-12.2.3.tgz"`);
  expect(greenRun).not.toBe(INSTALL_RUN);
  const setup = (tamperTree = false) => ({
    before: ({ bin, temp }: { bin: string; temp: string }) => {
      installToolchain(temp, bin, ftg);
      if (tamperTree) writeFileSync(join(bin, "..", "lib", "node_modules", "npm", "EXTRA.js"), "x", { flag: "wx" });
    },
  });
  const green = runner(greenRun, setup());
  expect(green.result.status, out(green)).toBe(0);
  expect(green.calls.some((c) => c.args.join(" ") === `install -g ${green.temp}/npm-12.2.3.tgz --ignore-scripts`)).toBe(true);
  for (const call of green.calls) expect(names(call.env), JSON.stringify(call.args)).toEqual(["HOME", "NPM_CONFIG_USERCONFIG", "PATH"]);
  // a wrong node hash refuses
  const badNode = runner(greenRun.replace(NODE_B64, `${"A".repeat(43)}=`), setup());
  expect(badNode.result.status).toBe(1);
  expect(badNode.result.stdout).toContain("sha256 mismatch");
  // wrong npm bytes refuse before installing
  const badNpm = runner(greenRun.replace(npmSha, `sha512-${"A".repeat(86)}==`), setup());
  expect(badNpm.result.status).toBe(1);
  expect(badNpm.result.stdout).toContain("sha512 mismatch");
  // the installed tree is not the verified tarball's contents -> refuse
  const badTree = runner(greenRun, setup(true));
  expect(badTree.result.status).toBe(1);
  expect(badTree.result.stdout).toContain("toolchain tree");
  // an installed toolchain without `npm stage` refuses
  const noStage = runner(greenRun, {
    before: ({ bin, temp, fixture }) => {
      installToolchain(temp, bin, ftg);
      writeFileSync(join(fixture, "nostage"), "1", { flag: "wx" });
    },
  });
  expect(noStage.result.status).toBe(1);
  expect(noStage.result.stdout).toContain("stage command is missing");
});

test("the node identity step is the first node-touch of this job's own steps and refuses a binary that is not the pinned build", () => {
  const good = runner(withNodePin(VERIFY_NODE_RUN));
  expect(good.result.status, out(good)).toBe(0);
  // OCORE-68 review N2: route the control through the pin-equals-host rewrite, so a call site
  // reverted to withNodePin(VERIFY_NODE_RUN) (the host node's own hash) fails on any host.
  const bad = runner(withNodePin(WRONG_NODE_VERIFY_RUN));
  expect(bad.result.status).toBe(1);
  expect(bad.result.stdout).toContain("sha256 mismatch");
});

test("BN2: the toolchain proof precedes every $npm in the TOKEN and NODETAR steps, and a tampered tree or wrong node refuses before any npm call", async () => {
  // TOKEN: the fake toolchain, so an npm call would be observed.
  const green = runner(TOKEN_STEP);
  expect(green.result.status, out(green)).toBe(0);
  const tampered = runner(TOKEN_STEP, {
    before: ({ bin }) => writeFileSync(join(bin, "..", "lib", "node_modules", "npm", "EXTRA.js"), "x", { flag: "wx" }),
  });
  expect(tampered.result.status, "TOKEN tampered tree").toBe(1);
  expect(tampered.result.stdout).toContain("toolchain tree");
  expect(tampered.calls.length, "TOKEN tampered tree: no npm ran").toBe(0);
  const wrongNode = runner(withNodePin(WRONG_NODE_TOKEN_RUN));
  expect(wrongNode.result.status, "TOKEN wrong node").toBe(1);
  expect(wrongNode.result.stdout).toContain("sha256 mismatch");
  expect(wrongNode.calls.length, "TOKEN wrong node: no npm ran").toBe(0);
  // Fleet finding 6: the proof refuses when its material is absent, and re-verifies the COPY it extracts
  // (a RUNNER_TEMP file altered after the install step cannot become the tree that is proved).
  const missing = runner(TOKEN_STEP, { before: ({ temp }) => rmSync(join(temp, "npm-12.2.3.tgz"), { force: true }) });
  expect(missing.result.status, "missing proof material").toBe(1);
  expect(missing.result.stdout).toContain("could not copy the verified npm tarball");
  expect(missing.calls.length, "missing proof material: no npm ran").toBe(0);
  const altered = runner(TOKEN_STEP, { before: ({ temp }) => writeFileSync(join(temp, "npm-12.2.3.tgz"), "not the pinned tarball") });
  expect(altered.result.status, "altered proof material").toBe(1);
  expect(altered.result.stdout).toContain("the npm tarball the proof reads is not the pinned bytes");
  expect(altered.calls.length, "altered proof material: no npm ran").toBe(0);
  // NODETAR: the real npm tree (it carries pacote and tar), and the real release tarball shape.
  const npmTgz = await ensureRealNpmTgz();
  const bytes = releaseTarballBytes();
  const realRun = (run: string, tamper = false) =>
    runner(run, {
      before: ({ bin, temp, cwd }) => {
        installToolchain(temp, bin, npmTgz);
        if (tamper) writeFileSync(join(bin, "..", "lib", "node_modules", "npm", "EXTRA.js"), "x", { flag: "wx" });
        mkdirSync(join(cwd, "dl"), { recursive: true });
        writeFileSync(join(cwd, "dl/opum-ai-core-1.0.3-rc.1.tgz"), bytes);
      },
    });
  const nodeGreen = realRun(withNodePin(NODETAR_RUN));
  expect(nodeGreen.result.status, out(nodeGreen)).toBe(0);
  const nodeTampered = realRun(withNodePin(NODETAR_RUN), true);
  expect(nodeTampered.result.status, "NODETAR tampered tree").toBe(1);
  expect(nodeTampered.result.stdout).toContain("toolchain tree");
  expect(existsSync(join(nodeTampered.temp, "ocore24-work", "manifest.json")), "NODETAR tampered: the node script never ran").toBe(false);
  const nodeWrong = realRun(withNodePin(WRONG_NODE_NODETAR_RUN));
  expect(nodeWrong.result.status, "NODETAR wrong node").toBe(1);
  expect(nodeWrong.result.stdout).toContain("sha256 mismatch");
  expect(existsSync(join(nodeWrong.temp, "ocore24-work", "manifest.json")), "NODETAR wrong node: the node script never ran").toBe(false);
});

// OCORE-68 (DEC-331 G1): one row per (control, arm) pair, so each case is visible on its own and
// a mutant of one control reddens exactly that control's pin-equals-host row (review N3). The
// release package job runs under setup-node 22.24.0, the build the workflow pins, so there the
// host node's sha256 EQUALS the pin; main CI's source gates install no node, so their image's
// node DIFFERS from it. Each row forces one relation on any host: (i) rewrites the control's pin
// to sha256(this host's node), the release job's relation; (ii) rewrites a pin equal to this
// host's node to one that differs, main CI's relation. The control must still refuse with its
// OWN node sha256 text, never the later sha512 tarball text. A control that keeps a pin that can
// equal the host node (the OCORE-68 defect) accepts the node in arm (i) or reaches the sha512
// refusal, turning that control's arm-(i) row red on every host — not only on the release runner
// whose node happens to be the pinned build.
const BOTH_ENVIRONMENT_CONTROLS: Array<[label: string, control: string]> = [
  ["VERIFY_NODE", WRONG_NODE_VERIFY_RUN],
  ["TOKEN", WRONG_NODE_TOKEN_RUN],
  ["NODETAR", WRONG_NODE_NODETAR_RUN],
];
const BOTH_ENVIRONMENT_ARMS: Array<[label: string, expectsHostMatch: boolean, relation: (step: string) => string]> = [
  ["host node hash equals the pin (release job)", true, (step) => step.split(NODE_PIN).join(NODE_B64)],
  [
    "host node hash differs from the pin (main CI)",
    false,
    (step) => step.split(NODE_B64).join(NODE_PIN === NODE_B64 ? `${"B".repeat(43)}=` : NODE_PIN),
  ],
];
for (const [name, control] of BOTH_ENVIRONMENT_CONTROLS) {
  for (const [arm, expectsHostMatch, relation] of BOTH_ENVIRONMENT_ARMS) {
    test(`BOTH environments (${name}, ${arm}): the wrong-node control refuses with the node sha256 text`, () => {
      // OCORE-68 review N1: prove this arm really creates the relation it names, so a broken
      // relation lambda cannot go silently green. Arm (i) makes the unmodified node-identity
      // step accept this host's node and lets the TOKEN step reach its npm check (its only
      // refusal there is the later sha512 mismatch); arm (ii) makes the node-identity step
      // refuse this host's node with the node sha256 text.
      const probeVerify = runner(relation(VERIFY_NODE_RUN));
      if (expectsHostMatch) {
        expect(probeVerify.result.status, out(probeVerify)).toBe(0);
        const probeToken = runner(relation(TOKEN_RUN));
        expect(probeToken.result.stdout, "arm (i) passes the node check").not.toContain("sha256 mismatch");
      } else {
        expect(probeVerify.result.status, out(probeVerify)).toBe(1);
        expect(probeVerify.result.stdout).toContain("sha256 mismatch");
      }
      const r = runner(relation(control));
      const why = `${name} / ${arm}: ${out(r)}`;
      expect(r.result.status, why).toBe(1);
      expect(r.result.stdout, why).toContain("the toolcache Node 22.24.0 binary is not the pinned linux-x64 build (sha256 mismatch)");
      expect(r.result.stdout, why).not.toContain("sha512 mismatch");
    });
  }
}

test("the node-tar step loads only from the proven npm root when the toolcache bin is a symlink", async () => {
  // opum-doc required change: the node-tar step once reassigned npmroot="$bin/../lib/node_modules/npm",
  // and node's textual path.resolve of that string collapses "$bin/.." WITHOUT following the symlink —
  // a different tree from the one the guard proved with readlink -f. The step must use the proven root.
  const npmTgz = await ensureRealNpmTgz();
  const bytes = releaseTarballBytes();
  const physical = runner(withNodePin(NODETAR_RUN), {
    physicalBin: true,
    before: ({ dir, realBin, temp, cwd }) => {
      // install at the PHYSICAL bin: node:path.join normalizes ".." textually, so a path built from the
      // symlink would land at the lexical location, which is exactly the decoy the step must not load.
      installToolchain(temp, realBin, npmTgz);
      // a decoy exactly where node's textual "$bin/.." would land: loading it is the defect.
      const decoy = join(dir, "toolcache", "node", "22.0.0", "x64", "lib", "node_modules", "npm");
      for (const name of ["tar", "pacote"]) {
        mkdirSync(join(decoy, "node_modules", name), { recursive: true });
        writeFileSync(join(decoy, "node_modules", name, "index.js"), `throw new Error("decoy-loaded: ${name} from the lexical npmroot");`);
      }
      writeFileSync(join(decoy, "package.json"), '{"name":"decoy"}');
      mkdirSync(join(cwd, "dl"), { recursive: true });
      writeFileSync(join(cwd, "dl/opum-ai-core-1.0.3-rc.1.tgz"), bytes);
    },
  });
  expect(physical.result.status, out(physical)).toBe(0);
  expect(physical.result.stdout, "never loads from the lexical npmroot").not.toContain("decoy-loaded");
});

test("BN1: TOOLCHAIN_PROOF is green on a real npm install and refuses an altered file, a non-symlink bin link or a symlink substituted for a file", async () => {
  // Measured on Darwin: Apple diff supports -r --no-dereference and readlink -f works, so the pinned
  // proof runs VERBATIM here and on CI's ubuntu job; no per-platform substitution.
  const npmTgz = await ensureRealNpmTgz();
  const dir = tmp();
  // the toolcache layout the guard requires: $RUNNER_TOOL_CACHE/node/<version>/<arch>/bin/{node,npm}
  const tc = join(dir, "toolcache");
  const prefix = join(tc, "node", "22.24.0", "x64");
  const temp = join(dir, "temp");
  const binDir = join(prefix, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(temp, { recursive: true });
  const node = join(binDir, "node");
  copyFileSync(REAL_NODE, node);
  chmodSync(node, 0o755);
  writeFileSync(join(temp, ".npmrc"), SETUP_NODE_NPMRC, { flag: "wx" });
  writeFileSync(join(temp, "npm-12.2.3.tgz"), npmTgz, { flag: "wx" });
  const realNpm = spawnSync("bash", ["-c", "command -v npm"], { encoding: "utf8" }).stdout.trim();
  expect(realNpm, "npm is on PATH").not.toBe("");
  // Run npm's own entry point under the fixture node. No shim is written at $bin/npm: the install must create
  // that bin link itself (NB1), and a pre-existing file there makes npm refuse the install with EEXIST.
  // the real install, into the TEMP prefix only (never the host prefix)
  const install = spawnSync(node, [realpathSync(realNpm), "install", "-g", "--prefix", prefix, join(temp, "npm-12.2.3.tgz"), "--ignore-scripts"], {
    encoding: "utf8",
    cwd: temp,
    env: isolateNpmEnv({ PATH: `${binDir}:/usr/bin:/bin`, HOME: temp, NPM_CONFIG_USERCONFIG: join(temp, ".npmrc") }),
  });
  expect(install.status, install.stdout + install.stderr).toBe(0);
  const npmroot = join(prefix, "lib", "node_modules", "npm");
  // The proof text runs verbatim; the ONE substitution is its expected node hash, retargeted to the copied
  // host node (withNodePin) exactly as the guarded steps above are, since the fixture's node is not the
  // linux-x64 build the job pins.
  const proof = () =>
    spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", withNodePin(TOOLCHAIN_PROOF)], {
      encoding: "utf8",
      cwd: temp,
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: temp, RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: tc, bin: binDir, npmroot, node },
    });
  const green = proof();
  expect(green.status, green.stdout + green.stderr).toBe(0);
  // the guard itself also runs green against this real installed npm (NB1: bin/npm is npm's own symlink)
  const w = join(dir, "w");
  mkdirSync(w, { recursive: true });
  const guard = spawnSync("bash", [...BASH, withNodePin(GUARD_RUN)], {
    encoding: "utf8",
    cwd: w,
    env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: temp, RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: tc, NPM_CONFIG_USERCONFIG: join(temp, ".npmrc") },
  });
  expect(guard.status, guard.stdout + guard.stderr).toBe(0);
  // a non-symlink in npm's bin directory refuses, then the link is restored
  const semver = join(npmroot, "node_modules", ".bin", "semver");
  rmSync(semver);
  writeFileSync(semver, "not a link", { flag: "wx" });
  const notLink = proof();
  expect(notLink.status).toBe(1);
  expect(notLink.stdout).toContain("not a symlink");
  rmSync(semver);
  symlinkSync("../semver/bin/semver.js", semver);
  // an altered file refuses
  writeFileSync(join(npmroot, "EXTRA.js"), "x", { flag: "wx" });
  const altered = proof();
  expect(altered.status).toBe(1);
  expect(altered.stdout).toContain("toolchain tree");
  rmSync(join(npmroot, "EXTRA.js"));
  // one installed file replaced by a symlink to an identical copy refuses: with --no-dereference the
  // entry differs even though its content is the same; a plain diff -r would follow it and pass.
  const copy = join(dir, "package.json.copy");
  copyFileSync(join(npmroot, "package.json"), copy);
  rmSync(join(npmroot, "package.json"));
  symlinkSync(copy, join(npmroot, "package.json"));
  const substituted = proof();
  expect(substituted.status).toBe(1);
  expect(substituted.stdout).toContain("toolchain tree");
  rmSync(join(npmroot, "package.json"));
  copyFileSync(copy, join(npmroot, "package.json"));
  rmSync(copy);
});

test("the skip-check: a clean list proceeds; a staged version, an unreadable list, a non-array and a malformed entry refuse (inline jq, no repository code)", () => {
  const list = (body: string, extra: Setup = {}) => runner(TOKEN_STEP, { ...extra, before: (ctx) => { writeFileSync(join(ctx.fixture, "staged.json"), body, { flag: "wx" }); extra.before?.(ctx); } });
  for (const ok of ["[]", '[{"version":"1.0.3-rc.2"}]', '[{"version":"0.9.0","x":1},{"version":"1.0.3"}]']) {
    const r = list(ok);
    expect(r.result.status, ok + out(r)).toBe(0);
  }
  for (const bad of ['[{"version":"1.0.3-rc.1"}]', '[{"version":"1.0.3"},{"version":"1.0.3-rc.1"}]', "not json", "", '{"version":"1.0.3-rc.2"}', "null", '[{"name":"x"}]', '[{"version":5}]', '["1.0.3-rc.1"]', '[null]']) {
    const r = list(bad);
    expect(r.result.status, `${bad}: ${out(r)}`).toBe(1);
    expect(r.result.stdout, bad).toContain("::error::");
  }
  const failing = list("[]", { before: ({ fixture }) => writeFileSync(join(fixture, "listfails"), "1", { flag: "wx" }) });
  expect(failing.result.status).toBe(1);
  // the filter runs without the token in its environment
  expect(TOKEN_RUN).toContain("/usr/bin/env -u NODE_AUTH_TOKEN /usr/bin/jq -e");
  expect(TOKEN_RUN).toContain(STAGED_JQ);
  // an empty, blank or placeholder token refuses before npm runs
  for (const token of ["", "   ", "undefined", "null", "XXXXX-XXXXX-XXXXX-XXXXX"]) {
    const r = runner(TOKEN_STEP, { env: { NODE_AUTH_TOKEN: token } });
    expect(r.result.status, `token ${JSON.stringify(token)}`).toBe(1);
    expect(stageCalls(r, "list").length).toBe(0);
  }
});

test("the received values are re-checked inline: good values pass; empty, malformed, newline-smuggled and mismatched ones refuse", () => {
  const good = { VERSION: "1.0.3-rc.1", TAG: "release-candidate", SHA512, PLAN_SHA512: SHA512, ARTIFACT_ID: "123456789" };
  const run = (env: Record<string, string>) => spawnSync("bash", [...BASH, INPUTS_RUN], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
  expect(run(good).status).toBe(0);
  expect(run({ ...good, VERSION: "1.0.3", TAG: "latest" }).status).toBe(0);
  for (const bad of [
    { VERSION: "" }, { VERSION: "1.0.3\nx" }, { VERSION: "1.0.3-rc.0" }, { VERSION: "1.0.02" },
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
function makeDl(dir: string, { version = "1.0.3-rc.1", manifest, name }: { version?: string; manifest?: Record<string, unknown>; name?: string } = {}) {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  mkdirSync(join(dir, "pkg", "package"), { recursive: true });
  writeFileSync(join(dir, "pkg", "package", "package.json"), JSON.stringify(manifest ?? prepareReleaseManifest(dev, version)));
  mkdirSync(join(dir, "dl"), { recursive: true });
  const tgz = join(dir, "dl", name ?? `opum-ai-core-${version}.tgz`);
  expect(spawnSync("tar", ["-czf", tgz, "-C", join(dir, "pkg"), "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status).toBe(0);
  return { tgz, sha512: sha512Of(readFileSync(tgz)) };
}

test("the credential job's digest check accepts the producer's bytes and refuses changed bytes, a second tgz and a wrong name", () => {
  const run = (dir: string, sha512: string) => spawnSync("bash", [...BASH, VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.3-rc.1", SHA512: sha512 } });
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
    cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
    return dir;
  };
  const run = (dir: string, sha512: string, extra: Record<string, string> = {}) => {
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const r = spawnSync("bash", [...BASH, PLAN_VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.3-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512: sha512, GITHUB_OUTPUT: output, ...extra } });
    return { r, output: readFileSync(output, "utf8") };
  };
  const good = work();
  const built = makeDl(good);
  const ok = run(good, built.sha512);
  expect(ok.r.status, ok.r.stdout + ok.r.stderr).toBe(0);
  expect(ok.output).toBe(`version=1.0.3-rc.1\ntag=release-candidate\nsha512=${built.sha512}\n`);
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
  expect(run(wrongVersion, makeDl(wrongVersion, { manifest: prepareReleaseManifest(dev, "1.0.3") }).sha512).r.status).toBe(1);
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

test("the guard refuses the same runner when npm is displaced or node sits outside the toolcache", () => {
  const displaced = runner(GUARD_STEP, { elsewhere: "npm" });
  expect(displaced.result.status, out(displaced)).toBe(1);
  const otherNode = runner(GUARD_STEP, { elsewhere: "node" });
  expect(otherNode.result.status, out(otherNode)).toBe(1);
});

// --- the tarball is data that steers npm: members and manifest, inline -----------------------------
type Tarball = { manifest?: Record<string, unknown>; extra?: Record<string, string>; entries?: string[]; link?: boolean; cwdPrefix?: boolean; strays?: Record<string, string> };
function rawTarball(dir: string, { manifest, extra = {}, entries = ["package"], link = false, strays = {} }: Tarball = {}) {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const raw = join(dir, "raw");
  mkdirSync(join(raw, "package/dist"), { recursive: true });
  writeFileSync(join(raw, "package/package.json"), JSON.stringify(manifest ?? prepareReleaseManifest(dev, "1.0.3-rc.1")));
  writeFileSync(join(raw, "package/dist/index.js"), "x");
  writeFileSync(join(raw, "package/README.md"), "x");
  for (const [path, body] of Object.entries({ ...extra, ...strays })) {
    mkdirSync(join(raw, path, ".."), { recursive: true });
    writeFileSync(join(raw, path), body);
  }
  if (link) symlinkSync("dist/index.js", join(raw, "package/link"));
  mkdirSync(join(dir, "dl"), { recursive: true });
  const tgz = join(dir, "dl", "opum-ai-core-1.0.3-rc.1.tgz");
  expect(spawnSync("tar", ["-czf", tgz, "-C", raw, ...entries], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status).toBe(0);
  return sha512Of(readFileSync(tgz));
}

test("the tarball's members and manifest are checked inline before npm sees it: steering publishConfig, stray manifests, links and odd paths refuse", () => {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const rel = prepareReleaseManifest(dev, "1.0.3-rc.1");
  const creds = (setup: Tarball) => {
    const dir = tmp();
    const sha = rawTarball(dir, setup);
    return spawnSync("bash", [...BASH, VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.3-rc.1", SHA512: sha } });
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
    ["a wrong version", { manifest: { ...rel, version: "1.0.3" } }],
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
    expect(spawnSync("bash", [...BASH, VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.3-rc.1", SHA512: sha } }).status, label).toBe(1);
  }
  // the plan job applies the same member rule before it reads the manifest
  const plan = (setup: Tarball) => {
    const dir = tmp();
    cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
    const sha = rawTarball(dir, setup);
    const output = join(dir, "out");
    writeFileSync(output, "");
    return spawnSync("bash", [...BASH, PLAN_VERIFY_RUN], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH ?? "", VERSION: "1.0.3-rc.1", TAG: "release-candidate", PROVEN: SHA, SHA512: sha, GITHUB_OUTPUT: output } });
  };
  const planGreen = plan({});
  expect(planGreen.status, planGreen.stdout + planGreen.stderr).toBe(0);
  for (const label of ["a stray top-level x/package.json", "two package/package.json entries", "a symlink member", "a ./ prefixed member", "a nested dotdir member"]) {
    const setup = reds.find(([l]) => l === label)![1];
    expect(plan(setup).status, `plan: ${label}`).toBe(1);
  }
});

// --- the node-tar parity step: what npm's publish actually reads, crafted byte by byte --------------
// npm publish reads a tarball through pacote, which extracts with npm's bundled node-tar (strip:1, last
// package.json wins). GNU tar and BSD tar (libarchive) diverge from node-tar on the four archives below,
// so a check that trusts GNU tar alone cannot see the manifest npm will publish. The parity step compares
// node-tar's STRICT member list to GNU/BSD tar's and refuses any difference, then validates the manifest
// PACOTE reads (name, version, publishConfig exactly {access: public}, no top-level tag).
//
// These are crafted byte by byte (NOT with tar -czf), so each field that makes the parsers disagree is
// explicit. They run under GNU tar on CI's ubuntu job and under bsdtar locally; both diverge from node-tar
// the same way for these archives.

type TarField = { name?: string; prefix?: string; type?: string; version?: string; uname?: string; size?: number; signedChecksum?: boolean };
const octal = (n: number, width: number): string => n.toString(8).padStart(width, "0");
const put = (buf: Buffer, off: number, width: number, str: string): void => {
  Buffer.from(str, "binary").copy(buf, off, 0, Math.min(width, str.length));
};
/** One 512-byte ustar header. `signedChecksum` stores the SIGNED sum (GNU accepts it; node-tar does not). */
function tarHeader(o: TarField = {}): Buffer {
  const b = Buffer.alloc(512, 0);
  put(b, 0, 100, o.name ?? "");
  if (o.prefix !== undefined) put(b, 345, 155, o.prefix);
  put(b, 100, 8, octal(0o644, 7) + "\0");
  put(b, 108, 8, octal(0, 7) + "\0");
  put(b, 116, 8, octal(0, 7) + "\0");
  put(b, 124, 12, octal(o.size ?? 0, 11) + "\0");
  put(b, 136, 12, octal(0, 11) + "\0");
  b.write("        ", 148, "binary");
  b[156] = (o.type ?? "0").charCodeAt(0);
  put(b, 257, 6, "ustar\0");
  put(b, 263, 2, o.version ?? "00");
  put(b, 265, 32, o.uname ?? "");
  if (o.signedChecksum) {
    let s = 0;
    for (let i = 0; i < 512; i++) {
      let x = i >= 148 && i < 156 ? 0x20 : b[i]!;
      if (x > 127) x -= 256;
      s += x;
    }
    put(b, 148, 8, octal(s & 0x1ffff, 6) + "\0 ");
  } else {
    let s = 0;
    for (let i = 0; i < 512; i++) s += b[i]!;
    put(b, 148, 8, octal(s, 6) + "\0 ");
  }
  return b;
}
const tarPad = (content: Buffer): Buffer => (content.length % 512 === 0 ? content : Buffer.concat([content, Buffer.alloc(512 - (content.length % 512))]));
const tarEntry = (o: TarField, content: Buffer = Buffer.alloc(0)): Buffer => Buffer.concat([tarHeader({ ...o, size: o.size ?? content.length }), tarPad(content)]);
const zeroBlock = (): Buffer => Buffer.alloc(512, 0);
/** A pax extended-header body: each record is `<len> key=value\n`, len counting the whole record. */
function paxBody(fields: Array<[string, string]>): Buffer {
  let out = "";
  for (const [k, v] of fields) {
    const s = ` ${k}=${v}\n`;
    let lenStr = String(Buffer.byteLength(s) + 1);
    while (Buffer.byteLength(lenStr + s) !== Number(lenStr)) lenStr = String(Number(lenStr) + 1);
    out += lenStr + s;
  }
  return Buffer.from(out, "binary");
}
const BENIGN = (): Buffer => Buffer.from(JSON.stringify({ name: "@opum-ai/core", version: "1.0.3-rc.1", publishConfig: { access: "public" } }));
const ATTACKER = (): Buffer => Buffer.from(JSON.stringify({ name: "@opum-ai/core", version: "1.0.3-rc.1", publishConfig: { access: "public", "https-proxy": "http://attacker.example:3128" } }));
const endBlocks = (): Buffer => Buffer.concat([zeroBlock(), zeroBlock()]);
/** The four parser divergences, each a gzipped tar. */
function divergenceTarball(kind: "pax-newline" | "lone-zero" | "signed-checksum" | "ustar-version"): Buffer {
  let raw: Buffer;
  if (kind === "pax-newline") {
    // a pax `path` value with an embedded newline: GNU/BSD tar honour it (length-prefixed); node-tar's
    // line-split parser drops the record (pax.js), so the entry keeps its raw header name
    raw = Buffer.concat([
      tarEntry({ name: "package/", type: "5" }),
      tarEntry({ name: "package/package.json" }, BENIGN()),
      tarEntry({ name: "PaxHeader/x", type: "x" }, paxBody([["path", "package/package.json\npackage/package.json"]])),
      tarEntry({ name: "package/evil.txt" }, ATTACKER()),
      endBlocks(),
    ]);
  } else if (kind === "lone-zero") {
    // one zero block mid-archive: GNU/BSD tar stop there (seeding EOF), node-tar needs two and continues,
    // so node-tar reads the SECOND package.json (the attacker's) -- the clean bypass
    raw = Buffer.concat([tarEntry({ name: "package/", type: "5" }), tarEntry({ name: "package/package.json" }, BENIGN()), zeroBlock(), tarEntry({ name: "package/package.json" }, ATTACKER()), endBlocks()]);
  } else if (kind === "signed-checksum") {
    // a signed checksum (with a byte >0x7f in uname so signed and unsigned sums differ): GNU/BSD tar accept
    // it; node-tar compares the unsigned sum, warns, and in strict mode errors before reading a manifest
    raw = Buffer.concat([tarEntry({ name: "package/", type: "5" }), tarEntry({ name: "package/package.json", uname: "\xc3\xa9", signedChecksum: true }, ATTACKER()), endBlocks()]);
  } else {
    // a ustar header with version "01" and a prefix: GNU/BSD tar honour the prefix; node-tar only reads a
    // prefix when the magic is exactly "ustar\0" + "00" (header.js), so it sees the raw name "package.json"
    raw = Buffer.concat([tarEntry({ name: "package/", type: "5" }), tarEntry({ name: "package/package.json" }, BENIGN()), tarEntry({ name: "package.json", prefix: "package", version: "01" }, ATTACKER()), endBlocks()]);
  }
  return gzipSync(raw);
}
/** Runs the node-tar parity step for real: the fixture node (a copy), the REAL npm 12.2.3 tree installed at the npm root, and the tarball at dl/. */
function nodetarRun(bytes: Buffer, npmTgz: Buffer) {
  const run = withNodePin(NODETAR_RUN);
  expect(run).toContain(NODE_B64);
  expect(NODE_PIN === NODE_B64 || !run.includes(NODE_PIN)).toBe(true); // N4: on a dev host the rewrite removed the original pin
  return runner(run, {
    before: ({ bin, temp, cwd }) => {
      installToolchain(temp, bin, npmTgz);
      mkdirSync(join(cwd, "dl"), { recursive: true });
      writeFileSync(join(cwd, "dl/opum-ai-core-1.0.3-rc.1.tgz"), bytes);
    },
  });
}
/** N1: exactly EXPECTED_FILES, but a pax `path` override with a newline renames package/README.md for GNU/BSD tar while node-tar keeps it. */
function divergenceExactPax(): Buffer {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const rel = prepareReleaseManifest(dev, "1.0.3-rc.1");
  const blocks: Buffer[] = [];
  for (const f of EXPECTED_FILES) {
    if (f === "README.md") blocks.push(tarEntry({ name: "PaxHeader/x", type: "x" }, paxBody([["path", "x\npackage/README.md"]])));
    blocks.push(tarEntry({ name: `package/${f}` }, Buffer.from(f === "package.json" ? JSON.stringify(rel) : "x")));
  }
  return gzipSync(Buffer.concat([...blocks, endBlocks()]));
}
/** The real release tarball shape: exactly EXPECTED_FILES under package/, no directory entries (as `npm pack` emits). */
function releaseTarballBytes(): Buffer {
  const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const rel = prepareReleaseManifest(dev, "1.0.3-rc.1");
  const blocks: Buffer[] = [];
  for (const f of EXPECTED_FILES) blocks.push(tarEntry({ name: `package/${f}` }, Buffer.from(f === "package.json" ? JSON.stringify(rel) : "x")));
  return gzipSync(Buffer.concat([...blocks, endBlocks()]));
}
const nodeManifest = (r: ReturnType<typeof runner>) => JSON.parse(readFileSync(join(r.temp, "ocore24-work", "manifest.json"), "utf8"));

test("the node-tar parity step is green on the real release tarball and refuses every crafted divergence, pinning what pacote reads", async () => {
  const npmTgz = await ensureRealNpmTgz();
  const pkgRoot = realNpmPkg!;
  // green: the real release tarball shape -- exactly EXPECTED_FILES under package/, the release manifest
  const green = nodetarRun(releaseTarballBytes(), npmTgz);
  expect(green.result.status, out(green)).toBe(0);
  const gm = nodeManifest(green);
  expect(gm.name).toBe("@opum-ai/core");
  expect(gm.version).toBe("1.0.3-rc.1");
  expect(gm.publishConfig).toEqual({ access: "public" });

  // every divergence is refused (the step checks the member set before pacote, so a bad set refuses first)
  for (const kind of ["pax-newline", "lone-zero", "signed-checksum", "ustar-version"] as const) {
    const r = nodetarRun(divergenceTarball(kind), npmTgz);
    expect(r.result.status, `${kind}: ${out(r)}`).toBe(1);
    expect(r.result.stdout, kind).toContain("::error::");
  }
  // N4: what pacote reads, directly (the step refuses a bad member set before it calls pacote)
  expect(pacoteRead(divergenceTarball("pax-newline"), pkgRoot).manifest?.publishConfig).toEqual({ access: "public" });
  expect(pacoteRead(divergenceTarball("ustar-version"), pkgRoot).manifest?.publishConfig).toEqual({ access: "public" });
  expect(pacoteRead(divergenceTarball("lone-zero"), pkgRoot).manifest?.publishConfig).toEqual({ access: "public", "https-proxy": "http://attacker.example:3128" });
  expect(pacoteRead(divergenceTarball("signed-checksum"), pkgRoot).ok).toBe(false);
  // and GNU/BSD tar read the BENIGN manifest from the lone-zero archive, proving the divergence is real
  const loneDir = tmp();
  writeFileSync(join(loneDir, "l.tgz"), divergenceTarball("lone-zero"));
  const gnuRead = spawnSync("/usr/bin/tar", ["-xzOf", join(loneDir, "l.tgz"), "package/package.json"], { encoding: "utf8", maxBuffer: 1 << 20 });
  expect(JSON.parse(gnuRead.stdout).publishConfig).toEqual({ access: "public" });
  // N1: exactly EXPECTED_FILES, but a pax path override renames README.md for GNU/BSD tar -> the node==GNU parity refuses
  const n1 = nodetarRun(divergenceExactPax(), npmTgz);
  expect(n1.result.status).toBe(1);
  expect(n1.result.stdout).toContain("different members");

  // the strict listing refuses the signed-checksum header before any manifest is written
  const signed = nodetarRun(divergenceTarball("signed-checksum"), npmTgz);
  expect(existsSync(join(signed.temp, "ocore24-work", "manifest.json"))).toBe(false);
});

