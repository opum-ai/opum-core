import { readFileSync } from "node:fs";
import { join } from "node:path";

import { verifyWorkflowProblems } from "./release-verify-scan";
import { PUBLISH_USES, canon, yamlKeyProblems } from "./workflow-scan-common";
export { PUBLISH_USES, yamlKeyProblems } from "./workflow-scan-common";

// The structural scanner over .github/workflows/release.yml (OCORE-17, OCORE-18).
// It parses the YAML and scans the PARSED document, so YAML comments drop out
// but a `#` line inside a block scalar is still scanned. Every rule here is
// mutated red in test/ocore17-release-gate.test.ts or test/ocore18-publish-job.test.ts.

export const PROVEN_EXPR = "${{ needs.gate.outputs.proven_sha }}";
const STAGE_SECRET = "${{ secrets.NPM_STAGE_TOKEN }}";
const PUBLISH = "publish";
/**
 * N4a, N4b and N4d (OCORE-20b2, DEC-331 a6 option A), byte for byte. The guard refuses a code-running
 * variable (BASH_ENV, ENV, NODE_OPTIONS), a committed .npmrc and any npm userconfig or globalconfig but
 * setup-node's. It is its own step with NO secret directly before the token step (bash sources BASH_ENV
 * before line 1, so only a step that holds no token can refuse it safely) and again the first lines of
 * each token step.
 */
export const GUARD_RUN = "for name in BASH_ENV ENV NODE_OPTIONS; do\n  if [ -n \"${!name+x}\" ]; then\n    echo \"::error::$name is set in the credential job; refusing. Nothing was staged.\"\n    exit 1\n  fi\ndone\nif [ -e .npmrc ] || [ -L .npmrc ]; then\n  echo \"::error::a .npmrc exists in the checkout; refusing. Nothing was staged.\"\n  exit 1\nfi\ntest ! -e .npmrc\nfor tool in npm node; do\n  case \"$(command -v \"$tool\")\" in\n    \"$RUNNER_TOOL_CACHE\"/node/*) ;;\n    *) echo \"::error::$tool does not resolve into the runner toolcache's node; refusing. Nothing was staged.\"; exit 1 ;;\n  esac\ndone\n[ \"${NPM_CONFIG_USERCONFIG:-}\" = \"$RUNNER_TEMP/.npmrc\" ] && [ \"$(npm config get userconfig)\" = \"$RUNNER_TEMP/.npmrc\" ] || { echo \"::error::the npm userconfig is not setup-node's file; refusing. Nothing was staged.\"; exit 1; }\nexpected=\"$(printf '%s\\n%s\\n%s' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' 'registry=https://registry.npmjs.org/' 'always-auth=false')\"\n[ \"$(<\"$RUNNER_TEMP/.npmrc\")\" = \"$expected\" ] || { echo \"::error::the npm userconfig is not exactly setup-node's content; refusing. Nothing was staged.\"; exit 1; }\nglobalconfig=\"$(npm config get globalconfig)\"\n[ -z \"${NPM_CONFIG_GLOBALCONFIG:-}\" ] && [ \"$globalconfig\" = \"$(npm prefix -g)/etc/npmrc\" ] && [ ! -e \"$globalconfig\" ] || { echo \"::error::an npm globalconfig is in effect; refusing. Nothing was staged.\"; exit 1; }\n";
/** The environment-policy preflight, before the first token read. */
export const PREFLIGHT_RUN = "api=\"https://api.github.com/repos/$REPO/environments/npm-release\"\nenvironment_status=\"$(curl -sS --proto =https -o environment.json -w '%{http_code}' -H @- -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \"$api\" <<< \"Authorization: Bearer $GH_TOKEN\")\"\nbranches_status=\"$(curl -sS --proto =https -o branch-policies.json -w '%{http_code}' -H @- -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \"$api/deployment-branch-policies\" <<< \"Authorization: Bearer $GH_TOKEN\")\"\nenv -u GH_TOKEN node scripts/release-plan.mjs environment --status \"$environment_status\" --policy environment.json --branches-status \"$branches_status\" --branches branch-policies.json\n";

/** OCORE-18's step 0, pinned byte for byte so it can only be removed, never softened. */
export const REFUSAL_RUN =
  'echo "::error::the credential job is closed: OCORE-19 (G3, the attestation bind) and OCORE-20 (the finalize peel) are not on the release route yet, and OCORE-20 removes this step in the same change that adds the peel. Nothing was staged."\nexit 1\n';
/**
 * Step 0 stays until OCORE-20b2b. `ARMED` is a constant of this module, never a caller option: the
 * real file is scanned armed, and only the removal change flips it.
 */
export const ARMED = true;

type Step = Record<string, any>;
const runOf = (step: Step | undefined) => String(step?.run ?? "");
const isCheckout = (step: Step | undefined) => /actions\/checkout/.test(step?.uses ?? "");
/** The publish job's own keys, exactly: nothing else (container, services, outputs) may carry a secret or start before step 0. */
export const PUBLISH_KEYS = ["name", "needs", "runs-on", "timeout-minutes", "environment", "concurrency", "permissions", "env", "steps"];
export const PUBLISH_ENV_KEYS = ["PROVEN", "SHA512", "TAG", "VERSION"];
/** The two secret-bearing steps' run text, byte for byte, so each can only be removed, never softened. */
export const TOKEN_RUN = "for name in BASH_ENV ENV NODE_OPTIONS; do\n  if [ -n \"${!name+x}\" ]; then\n    echo \"::error::$name is set in the credential job; refusing. Nothing was staged.\"\n    exit 1\n  fi\ndone\nif [ -e .npmrc ] || [ -L .npmrc ]; then\n  echo \"::error::a .npmrc exists in the checkout; refusing. Nothing was staged.\"\n  exit 1\nfi\ntest ! -e .npmrc\nfor tool in npm node; do\n  case \"$(command -v \"$tool\")\" in\n    \"$RUNNER_TOOL_CACHE\"/node/*) ;;\n    *) echo \"::error::$tool does not resolve into the runner toolcache's node; refusing. Nothing was staged.\"; exit 1 ;;\n  esac\ndone\n[ \"${NPM_CONFIG_USERCONFIG:-}\" = \"$RUNNER_TEMP/.npmrc\" ] && [ \"$(npm config get userconfig)\" = \"$RUNNER_TEMP/.npmrc\" ] || { echo \"::error::the npm userconfig is not setup-node's file; refusing. Nothing was staged.\"; exit 1; }\nexpected=\"$(printf '%s\\n%s\\n%s' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' 'registry=https://registry.npmjs.org/' 'always-auth=false')\"\n[ \"$(<\"$RUNNER_TEMP/.npmrc\")\" = \"$expected\" ] || { echo \"::error::the npm userconfig is not exactly setup-node's content; refusing. Nothing was staged.\"; exit 1; }\nglobalconfig=\"$(npm config get globalconfig)\"\n[ -z \"${NPM_CONFIG_GLOBALCONFIG:-}\" ] && [ \"$globalconfig\" = \"$(npm prefix -g)/etc/npmrc\" ] && [ ! -e \"$globalconfig\" ] || { echo \"::error::an npm globalconfig is in effect; refusing. Nothing was staged.\"; exit 1; }\ntoken=\"$(printf '%s' \"${NODE_AUTH_TOKEN:-}\" | tr -d '[:space:]')\"\ncase \"$token\" in\n  \"\"|undefined|null|XXXXX-XXXXX-XXXXX-XXXXX)\n    echo \"::error::the npm-release environment's NPM_STAGE_TOKEN secret is empty or a placeholder. Nothing was staged.\"\n    exit 1 ;;\nesac\necho \"the stage-only token is present (${#token} characters; the value is never printed)\"\nnpm stage list @opum-ai/core --json --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ > staged.json\nenv -u NODE_AUTH_TOKEN node scripts/release-plan.mjs staged --staged staged.json --version \"$VERSION\"\n";
export const STAGE_RUN = "for name in BASH_ENV ENV NODE_OPTIONS; do\n  if [ -n \"${!name+x}\" ]; then\n    echo \"::error::$name is set in the credential job; refusing. Nothing was staged.\"\n    exit 1\n  fi\ndone\nif [ -e .npmrc ] || [ -L .npmrc ]; then\n  echo \"::error::a .npmrc exists in the checkout; refusing. Nothing was staged.\"\n  exit 1\nfi\ntest ! -e .npmrc\nfor tool in npm node; do\n  case \"$(command -v \"$tool\")\" in\n    \"$RUNNER_TOOL_CACHE\"/node/*) ;;\n    *) echo \"::error::$tool does not resolve into the runner toolcache's node; refusing. Nothing was staged.\"; exit 1 ;;\n  esac\ndone\n[ \"${NPM_CONFIG_USERCONFIG:-}\" = \"$RUNNER_TEMP/.npmrc\" ] && [ \"$(npm config get userconfig)\" = \"$RUNNER_TEMP/.npmrc\" ] || { echo \"::error::the npm userconfig is not setup-node's file; refusing. Nothing was staged.\"; exit 1; }\nexpected=\"$(printf '%s\\n%s\\n%s' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' 'registry=https://registry.npmjs.org/' 'always-auth=false')\"\n[ \"$(<\"$RUNNER_TEMP/.npmrc\")\" = \"$expected\" ] || { echo \"::error::the npm userconfig is not exactly setup-node's content; refusing. Nothing was staged.\"; exit 1; }\nglobalconfig=\"$(npm config get globalconfig)\"\n[ -z \"${NPM_CONFIG_GLOBALCONFIG:-}\" ] && [ \"$globalconfig\" = \"$(npm prefix -g)/etc/npmrc\" ] && [ ! -e \"$globalconfig\" ] || { echo \"::error::an npm globalconfig is in effect; refusing. Nothing was staged.\"; exit 1; }\nnpm stage publish \"./dl/opum-ai-core-${VERSION}.tgz\" --provenance --access public --ignore-scripts --tag \"$TAG\" --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n";
/**
 * N1 and N3 (OCORE-20a): the publish job's steps, in order, each pinned whole.
 * A uses step is pinned by exact equality of its `with:` (so a registry-url, scope, mirror,
 * repository, run-id or github-token key cannot be added) and a run step by its exact run text,
 * so a substring refusal cannot be dodged by building a name in pieces. Keys are an exact set too.
 */
export const PUBLISH_BODY: Array<{ uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }> = [
  { run: "safe() { local q; q=\"$(printf '%q' \"$1\")\"; printf '%s' \"${q//%/%25}\"; }\n[[ $PROVEN =~ ^[0-9a-f]{40}$ ]] || { echo \"::error::the gate's proven_sha $(safe \"$PROVEN\") is empty or not 40 hex characters\"; exit 1; }\n[[ $SHA512 =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]] || { echo \"::error::the package job's tarball_sha512 $(safe \"$SHA512\") is empty or malformed\"; exit 1; }\n[[ $VERSION =~ ^1\\.0\\.0(-rc\\.[1-9][0-9]*)?$ ]] || { echo \"::error::version $(safe \"$VERSION\") is not 1.0.0 or 1.0.0-rc.N\"; exit 1; }\n[[ $TAG == release-candidate || $TAG == latest ]] || { echo \"::error::tag $(safe \"$TAG\") is not release-candidate or latest\"; exit 1; }\n" },
  { uses: "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803", with: {"ref": PROVEN_EXPR, "persist-credentials": false} },
  { run: "test \"$(git rev-parse HEAD)\" = \"$PROVEN\"" },
  { uses: "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444", with: {"node-version": 22, "registry-url": "https://registry.npmjs.org"} },
  { run: "npm install -g npm@12.2.3 --ignore-scripts" },
  { run: "node scripts/assert-npm-stage.mjs" },
  { uses: "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093", with: {"name": "opum-core-release-tarball", "path": "dl"} },
  { run: "node scripts/release-plan.mjs inputs --version \"$VERSION\" --tag \"$TAG\" --proven-sha \"$PROVEN\" --sha512 \"$SHA512\"\ntarball=\"dl/opum-ai-core-${VERSION}.tgz\"\n[[ \"$(find dl -name '*.tgz' | wc -l | tr -d ' ')\" == 1 && -f \"$tarball\" ]] || { echo \"::error::dl must hold exactly opum-ai-core-${VERSION}.tgz\"; exit 1; }\ngot=\"sha512-$(openssl dgst -sha512 -binary \"$tarball\" | openssl base64 -A)\"\n[[ \"$got\" == \"$SHA512\" ]] || { echo \"::error::the downloaded tarball is not the package job's bytes (sha512 mismatch)\"; exit 1; }\ntar -xzOf \"$tarball\" package/package.json > manifest.json\nnode scripts/release-plan.mjs tarball --manifest manifest.json --version \"$VERSION\"\n" },
  { run: "status=\"$(curl -sS --proto =https -o dist-tags.json -w '%{http_code}' 'https://registry.npmjs.org/-/package/@opum-ai%2fcore/dist-tags')\"\nnode scripts/release-plan.mjs plan --version \"$VERSION\" --tag \"$TAG\" --status \"$status\" --dist-tags dist-tags.json\n" },
  { run: GUARD_RUN },
  { run: PREFLIGHT_RUN, env: { GH_TOKEN: "${{ github.token }}", REPO: "${{ github.repository }}" } },
  { run: GUARD_RUN },
  { run: TOKEN_RUN, env: { NODE_AUTH_TOKEN: STAGE_SECRET } },
  { run: STAGE_RUN, env: { NODE_AUTH_TOKEN: STAGE_SECRET } },
];
/** N2: the four publish env values, exactly. */
export const PUBLISH_ENV: Record<string, string> = {
  PROVEN: PROVEN_EXPR,
  SHA512: "${{ needs.package.outputs.tarball_sha512 }}",
  TAG: "${{ inputs.tag }}",
  VERSION: "${{ inputs.version }}",
};

const pinned = (uses: string) => /@[0-9a-f]{40}( |$)/.test(uses);

const VERIFY_PATH = join(__dirname, "..", ".github/workflows/release-verify.yml");
/** The pinned run texts that legitimately name BASH_ENV, ENV and NODE_OPTIONS (to refuse them). */
const GUARDED_RUNS = [GUARD_RUN, TOKEN_RUN, STAGE_RUN];
const scrub = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === "string" && GUARDED_RUNS.includes(v) ? "" : v));

/**
 * Every structural problem in a release workflow text AND in the release route it depends on:
 * release-verify.yml (G3, finalize and its peel), which this function READS FROM DISK ITSELF.
 * There is no caller-supplied route, result or switch: an option such as `{ route: [] }` is ignored.
 */
export function workflowProblems(source: string): string[] {
  return workflowProblemsWithRoute(source, readFileSync(VERIFY_PATH, "utf8"), { armed: ARMED });
}

/** As workflowProblems, over a given release-verify.yml TEXT (never a result), so a red route can be proved. */
export function workflowProblemsWithRoute(source: string, routeSource: string, { armed = ARMED }: { armed?: boolean | undefined } = {}): string[] {
  const problems: string[] = yamlKeyProblems(source);
  for (const problem of verifyWorkflowProblems(routeSource)) problems.push(`release-verify.yml: ${problem}`);
  const doc = Bun.YAML.parse(source) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: Record<string, any>;
  };
  const whole = JSON.stringify(doc);
  if (/\bnpm publish\b/.test(whole)) problems.push("a bare npm publish appears");
  // Everything but the publish job (workflow-level env and defaults, gate, package) holds
  // no secret, no id-token and no npm token variable.
  const { [PUBLISH]: _publish, ...otherJobs } = doc.jobs;
  const outside = JSON.stringify({ ...doc, jobs: otherJobs });
  if (/secrets/i.test(outside)) problems.push("a secret is read outside the publish job");
  if (/id-token/i.test(outside)) problems.push("id-token appears outside the publish job");
  if (/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN/i.test(outside)) problems.push("an npm token variable appears outside the publish job");
  // id-token: write is job-wide, so code that runs before or in step 0 can mint an OIDC token.
  // These variables each make a runner or a shell run code of the caller's choosing.
  if (/BASH_ENV|NODE_OPTIONS|GITHUB_ENV|GITHUB_PATH/i.test(scrub(doc))) problems.push("BASH_ENV, NODE_OPTIONS, GITHUB_ENV or GITHUB_PATH appears in the workflow");
  if ((doc as any).env !== undefined) problems.push("the workflow has a workflow-level env");
  if ((doc as any).defaults !== undefined) problems.push("the workflow has workflow-level defaults");
  if (/self-hosted/.test(whole)) problems.push("a self-hosted runner");
  if (Object.keys(doc.on).join() !== "workflow_dispatch") problems.push("trigger is not workflow_dispatch only");
  if (JSON.stringify(doc.permissions) !== '{"contents":"read"}') problems.push("workflow-level permissions are not exactly contents: read");

  for (const [name, job] of Object.entries(doc.jobs)) {
    const text = JSON.stringify(job);
    const credentialed = name === PUBLISH;
    if (job["runs-on"] !== "ubuntu-latest") problems.push(`job ${name} runs-on is ${JSON.stringify(job["runs-on"])}, not exactly "ubuntu-latest"`);
    // Permissions: read everywhere; id-token: write ONLY on the publish job.
    for (const [perm, level] of Object.entries(job.permissions ?? {}))
      if (!(credentialed && perm === "id-token" && level === "write") && level !== "read")
        problems.push(`job ${name}: permission ${perm} is ${level}`);
    if (credentialed && job.permissions?.["id-token"] !== "write") problems.push("the publish job lacks id-token: write");
    if (credentialed && canon(job.permissions) !== canon({ contents: "read", "id-token": "write", actions: "read" })) problems.push("the publish job permissions are not exactly contents: read, id-token: write and actions: read");
    if (!credentialed && /id-token/i.test(text)) problems.push(`job ${name} mentions id-token`);
    // The environment, the secret and the publish command belong to the publish job alone.
    if (credentialed) {
      if (job.environment !== "npm-release") problems.push("the publish job is not in the npm-release environment");
      const extraKeys = Object.keys(job).filter((key) => !PUBLISH_KEYS.includes(key));
      if (extraKeys.length) problems.push(`the publish job carries keys outside the allowlist: ${extraKeys.join(", ")}`);
      if (/GITHUB_ENV|GITHUB_PATH|NODE_OPTIONS/i.test(scrub(job))) problems.push("the publish job mentions GITHUB_ENV, GITHUB_PATH or NODE_OPTIONS");
      if (Object.keys(job.env ?? {}).sort().join() !== PUBLISH_ENV_KEYS.join()) problems.push(`the publish job env keys are not exactly ${PUBLISH_ENV_KEYS.join(", ")}`);
      if (/working-directory/.test(text)) problems.push("the publish job sets a working-directory");
      for (const step of job.steps ?? []) {
        if (step.uses !== undefined && !PUBLISH_USES.includes(String(step.uses).split(" ")[0] ?? "")) problems.push(`the publish job runs ${step.uses}, outside its exact uses allowlist`);
        // Only the pinned steps may carry env, with exactly the pinned keys (the preflight's GH_TOKEN, the two token steps' NODE_AUTH_TOKEN).
        const at = (job.steps as Step[]).indexOf(step) - (armed ? 1 : 0);
        if (canon(step.env) !== canon(PUBLISH_BODY[at]?.env)) problems.push(`step "${step.name}" has env keys [${Object.keys(step.env ?? {})}], outside the exact allowlist`);
      }
      if (runOf(job.steps?.at(-2)) !== TOKEN_RUN) problems.push("the token and skip-check step is not byte for byte its pinned text");
      if (runOf(job.steps?.at(-1)) !== STAGE_RUN) problems.push("the stage step is not byte for byte its pinned text");
      if (/secrets|NODE_AUTH_TOKEN|NPM_TOKEN/i.test(JSON.stringify(job.env ?? {}))) problems.push("the publish job env carries a secret or token variable");
      let secretSteps = 0;
      for (const step of job.steps ?? []) {
        if (!/secrets/i.test(JSON.stringify(step))) continue;
        secretSteps += 1;
        const { NODE_AUTH_TOKEN: _token, ...otherEnv } = step.env ?? {};
        const allowed =
          step.uses === undefined &&
          /\bnpm stage (list|publish)\b/.test(runOf(step)) &&
          step.env?.NODE_AUTH_TOKEN === STAGE_SECRET &&
          !/secrets/i.test(JSON.stringify({ ...step, env: otherEnv }));
        if (!allowed) problems.push(`step "${step.name}" reads a secret outside NODE_AUTH_TOKEN of an npm stage step`);
      }
      if (secretSteps !== 2) problems.push(`the stage-only secret is read in ${secretSteps} steps, expected exactly 2`);
      if (JSON.stringify(job.concurrency) !== '{"group":"release-publish","cancel-in-progress":false}')
        problems.push("the publish job lacks a non-cancellable concurrency group");
    } else {
      if (job.environment !== undefined) problems.push(`job ${name} names an environment`);
      if (/\bsecrets\b/i.test(text)) problems.push(`job ${name} reads a secret`);
      if (/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN/i.test(text)) problems.push(`job ${name} carries an npm token variable`);
      if (/\bnpm stage publish\b/.test(text)) problems.push(`job ${name} runs npm stage publish`);
    }
    if ("continue-on-error" in job) problems.push(`job ${name} has continue-on-error`);
    for (const step of job.steps ?? []) {
      if ("continue-on-error" in step) problems.push(`step "${step.name}" has continue-on-error`);
      if (runOf(step).includes("${{")) problems.push(`step "${step.name}" interpolates an expression into run:`);
    }
    if (/\b(always|cancelled|failure)\s*\(/.test(text)) problems.push(`job ${name} uses a status-function condition`);
    if (job.uses !== undefined) problems.push(`job ${name} is a reusable-workflow call (uses:); the design has none`);
    for (const step of job.steps ?? []) {
      if (step.run !== undefined && step.shell !== "bash") problems.push(`step "${step.name}" has no shell: bash (pipefail)`);
      if (step.uses && !pinned(step.uses)) problems.push(`${step.uses} is not pinned to a SHA`);
    }
  }

  // gate and package (OCORE-17).
  const gate: Step[] = doc.jobs.gate?.steps ?? [];
  const pack: Step[] = doc.jobs.package?.steps ?? [];
  if (!runOf(gate[0]).includes("refs/heads/main")) problems.push("the main refusal is not the first gate step");
  if (!isCheckout(gate[1])) problems.push("gate does not check out directly after the main refusal");
  const prove = gate.map(runOf).find((run) => run.includes("prove-run.mjs")) ?? "";
  if (!prove.includes('--head-sha "$SHA"')) problems.push("the proof is not against --head-sha $SHA");
  if (!/--event push\b/.test(prove) || /--event (?!push\b)/.test(prove)) problems.push("the proof's event list is not exactly push");
  const checkoutAt = pack.findIndex(isCheckout);
  if (checkoutAt !== 0) problems.push("the package job does not start with the checkout");
  const headStep = pack[checkoutAt + 1];
  if (!/git rev-parse HEAD.*= "\$PROVEN"/.test(runOf(headStep)) || headStep?.env?.PROVEN !== PROVEN_EXPR)
    problems.push("HEAD == $PROVEN (the gate's proven_sha) is not directly after the package checkout");
  if (pack[checkoutAt]?.with?.ref !== PROVEN_EXPR) problems.push("the package checkout is not at the gate's proven_sha");
  const packRuns = pack.map(runOf);
  const idx = (needle: string) => packRuns.findIndex((run) => run.includes(needle));
  if (!packRuns.some((run) => run.includes("npm pack --ignore-scripts"))) problems.push("npm pack lacks --ignore-scripts");
  const prepared = idx("prepare-release-manifest.mjs");
  for (const needle of ["check-package.mjs --release", "smoke-packed.mjs"])
    if (!(idx(needle) > prepared && prepared > -1)) problems.push(`${needle} does not come after prepare`);
  if (!(idx("assert-npm-stage.mjs") > -1 && idx("assert-npm-stage.mjs") < idx("bun run build")))
    problems.push("npm stage is not asserted before the build");
  if (!doc.jobs.package?.outputs?.tarball_sha512) problems.push("the package job exports no tarball_sha512");

  // publish (OCORE-18).
  const job = doc.jobs[PUBLISH];
  if (job === undefined) return [...problems, "there is no publish job"];
  const steps: Step[] = job.steps ?? [];
  const needs = [job.needs].flat();
  if (needs.slice().sort().join() !== "gate,package") problems.push("the publish job does not need exactly gate and package");
  if (canon(job.env) !== canon(PUBLISH_ENV)) problems.push("the publish job env values are not exactly the pinned expressions");
  const first = armed ? 0 : -1;
  if (armed && (steps[0]?.uses !== undefined || runOf(steps[0]) !== REFUSAL_RUN || Object.keys(steps[0] ?? {}).sort().join() !== "name,run,shell"))
    problems.push("the fail-closed refusal is not the publish job's first step");
  const body = steps.slice(first + 1);
  if (body.length !== PUBLISH_BODY.length) problems.push(`the publish job has ${body.length} live steps after step 0, expected exactly ${PUBLISH_BODY.length}`);
  body.forEach((step, i) => {
    const want = PUBLISH_BODY[i];
    if (want === undefined) return;
    const wantKeys = want.uses ? ["uses", "with"] : ["name", "shell", "run", ...(want.env ? ["env"] : [])];
    if (Object.keys(step).sort().join() !== wantKeys.sort().join()) problems.push(`publish step ${i + 1} keys [${Object.keys(step)}] are not exactly [${wantKeys}]`);
    if (want.uses !== undefined) {
      if (String(step.uses).split(" ")[0] !== want.uses) problems.push(`publish step ${i + 1} is not ${want.uses}`);
      if (canon(step.with) !== canon(want.with)) problems.push(`publish step ${i + 1} (${want.uses.split("@")[0]}) with: is not exactly its pinned keys and values`);
    } else {
      if (runOf(step) !== want.run) problems.push(`publish step ${i + 1} run text is not byte for byte its pinned text`);
      if (want.env && canon(step.env) !== canon(want.env)) problems.push(`publish step ${i + 1} env is not exactly its pinned env`);
    }
  });
  const at = (pred: (s: Step) => boolean) => body.findIndex(pred);
  const runAt = (needle: string) => at((s) => runOf(s).includes(needle));
  if (!/PROVEN/.test(runOf(body[0])) || !/SHA512/.test(runOf(body[0])))
    problems.push("the first live publish step does not re-check the gate and package outputs");
  const co = at(isCheckout);
  if (co !== 1) problems.push("the publish checkout does not follow the output re-check directly");
  if (body[co]?.with?.ref !== PROVEN_EXPR) problems.push("the publish checkout is not at the gate's proven_sha");
  if (!/git rev-parse HEAD.*= "\$PROVEN"/.test(runOf(body[co + 1]))) problems.push("HEAD == $PROVEN does not directly follow the publish checkout");
  const install = runAt("npm install -g npm@12.2.3 --ignore-scripts");
  const assertStage = runAt("assert-npm-stage.mjs");
  const download = at((s) => /download-artifact/.test(s.uses ?? ""));
  const verify = runAt("openssl dgst -sha512");
  const plan = runAt("release-plan.mjs plan");
  const staged = runAt("release-plan.mjs staged");
  const publishAt = runAt("npm stage publish");
  if (!(co < install && install < assertStage && assertStage < download)) problems.push("the npm pin and G2 do not come before the artifact download");
  if (!(download < verify && verify < publishAt)) problems.push("the artifact sha512 is not verified between download and stage");
  if (!(plan > -1 && plan < publishAt)) problems.push("the registry plan does not run before staging");
  if (!(staged > -1 && staged < publishAt)) problems.push("the staged skip-check does not run before staging");
  if (publishAt !== body.length - 1) problems.push("npm stage publish is not the last step");
  const tokenStep = body[body.length - 2];
  if (!(/\bnpm stage list\b/.test(runOf(tokenStep)) && tokenStep?.env?.NODE_AUTH_TOKEN === STAGE_SECRET))
    problems.push("the token and skip-check step is not directly before npm stage publish");
  if (!/--provenance --access public --ignore-scripts --tag "\$TAG"/.test(runOf(body[publishAt]))) problems.push("npm stage publish lacks its flags");
  if (!/dl\/opum-ai-core-\$\{VERSION\}\.tgz/.test(runOf(body[publishAt]))) problems.push("npm stage publish does not stage the downloaded tarball");
  const stageCount = steps.map(runOf).join("\n").match(/\bnpm stage publish\b/g)?.length ?? 0;
  if (stageCount !== 1) problems.push(`npm stage publish appears ${stageCount} times in the publish job's run text, expected exactly 1`);
  for (const step of steps) if (/\bbun\b|\btsc\b|npm pack|npm run|prepare-release-manifest/.test(runOf(step))) problems.push("the publish job rebuilds instead of staging the artifact");
  for (const step of steps) if (step.if !== undefined) problems.push("a publish step has an if:");
  return problems;
}

/** N4c (OCORE-20a): the ci.yml step that refuses a committed .npmrc, byte for byte. */
export const NPMRC_STEP_RUN =
  'found="$(find . -path ./.git -prune -o -iname \'.npmrc\' -print)"\nif [ -n "$found" ]; then\n  echo "::error::a committed .npmrc is refused (it can redirect the release registry or token): $(printf \'%s\' "$found" | tr \'\\n\' \' \')"\n  exit 1\nfi\necho "no .npmrc in the tree"\n';

/**
 * The structural scan over ci.yml. prove-run requires a successful ci.yml run at the SHA, so the
 * .npmrc step is the effective N4c gate and must not be disableable: a step key, a job key or a
 * workflow-level env or defaults that could skip, soften or redirect it is a problem.
 */
export function ciWorkflowProblems(source: string): string[] {
  const problems: string[] = yamlKeyProblems(source);
  const doc = Bun.YAML.parse(source) as any;
  if (doc.env !== undefined) problems.push("ci.yml has a workflow-level env");
  if (doc.defaults !== undefined) problems.push("ci.yml has workflow-level defaults");
  const job = doc.jobs?.["source-gates"];
  if (job === undefined) return [...problems, "ci.yml has no source-gates job"];
  for (const key of ["if", "continue-on-error", "env", "defaults", "container", "services"])
    if (job[key] !== undefined) problems.push(`source-gates has ${key}`);
  if (job["runs-on"] !== "ubuntu-latest") problems.push("source-gates does not run on exactly ubuntu-latest");
  const steps: Step[] = job.steps ?? [];
  if (!isCheckout(steps[0]) || Object.keys(steps[0] ?? {}).sort().join() !== "uses,with") problems.push("source-gates does not start with a bare checkout");
  const step = steps[1];
  if (step === undefined || Object.keys(step).sort().join() !== "name,run,shell") problems.push("the .npmrc step is not directly after the checkout with exactly the keys name, shell, run");
  if (step?.shell !== "bash") problems.push("the .npmrc step shell is not bash");
  if (runOf(step) !== NPMRC_STEP_RUN) problems.push("the .npmrc step run text is not byte for byte its pinned text");
  return problems;
}
