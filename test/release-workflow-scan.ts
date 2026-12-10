// The structural scanner over .github/workflows/release.yml (OCORE-17, OCORE-18).
// It parses the YAML and scans the PARSED document, so YAML comments drop out
// but a `#` line inside a block scalar is still scanned. Every rule here is
// mutated red in test/ocore17-release-gate.test.ts or test/ocore18-publish-job.test.ts.

export const PROVEN_EXPR = "${{ needs.gate.outputs.proven_sha }}";
const STAGE_SECRET = "${{ secrets.NPM_STAGE_TOKEN }}";
const PUBLISH = "publish";
/** OCORE-18's step 0, pinned byte for byte so it can only be removed, never softened. */
export const REFUSAL_RUN =
  'echo "::error::the credential job is closed: OCORE-19 (G3, the attestation bind) and OCORE-20 (the finalize peel) are not on the release route yet, and OCORE-20 removes this step in the same change that adds the peel. Nothing was staged."\nexit 1\n';
/** What OCORE-19 and OCORE-20 must put on the route before the refusal may go. */
export const G3_MARKER = "verify-attestation.mjs";

type Step = Record<string, any>;
const runOf = (step: Step | undefined) => String(step?.run ?? "");
const isCheckout = (step: Step | undefined) => /actions\/checkout/.test(step?.uses ?? "");
/** The publish job's own keys, exactly: nothing else (container, services, outputs) may carry a secret or start before step 0. */
export const PUBLISH_KEYS = ["name", "needs", "runs-on", "timeout-minutes", "environment", "concurrency", "permissions", "env", "steps"];
/** The only actions the publish job may run, at their pinned SHAs: an arbitrary pinned action can declare runs.pre, which would run before step 0 with id-token. */
export const PUBLISH_USES = [
  "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
  "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444",
  "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
];
export const PUBLISH_ENV_KEYS = ["PROVEN", "SHA512", "TAG", "VERSION"];
/** The two secret-bearing steps' run text, byte for byte, so each can only be removed, never softened. */
export const TOKEN_RUN =
  "token=\"$(printf '%s' \"${NODE_AUTH_TOKEN:-}\" | tr -d '[:space:]')\"\ncase \"$token\" in\n  \"\"|undefined|null|XXXXX-XXXXX-XXXXX-XXXXX)\n    echo \"::error::the npm-release environment's NPM_STAGE_TOKEN secret is empty or a placeholder. Nothing was staged.\"\n    exit 1 ;;\nesac\necho \"the stage-only token is present (${#token} characters; the value is never printed)\"\nnpm stage list @opum-ai/core --json > staged.json\nenv -u NODE_AUTH_TOKEN node scripts/release-plan.mjs staged --staged staged.json --version \"$VERSION\"\n";
export const STAGE_RUN =
  'npm stage publish "./dl/opum-ai-core-${VERSION}.tgz" --provenance --access public --ignore-scripts --tag "$TAG"';
const pinned = (uses: string) => /@[0-9a-f]{40}( |$)/.test(uses);

/**
 * Every structural problem in a release workflow text. `armed` is true while the
 * OCORE-18 fail-closed refusal is the credential job's first step; OCORE-20
 * removes it, and the scan must still pass over the job that remains.
 */
export function workflowProblems(source: string, { armed = true } = {}): string[] {
  const problems: string[] = [];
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
  if (/BASH_ENV|NODE_OPTIONS|GITHUB_ENV|GITHUB_PATH/i.test(whole)) problems.push("BASH_ENV, NODE_OPTIONS, GITHUB_ENV or GITHUB_PATH appears in the workflow");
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
    if (!credentialed && /id-token/i.test(text)) problems.push(`job ${name} mentions id-token`);
    // The environment, the secret and the publish command belong to the publish job alone.
    if (credentialed) {
      if (job.environment !== "npm-release") problems.push("the publish job is not in the npm-release environment");
      const extraKeys = Object.keys(job).filter((key) => !PUBLISH_KEYS.includes(key));
      if (extraKeys.length) problems.push(`the publish job carries keys outside the allowlist: ${extraKeys.join(", ")}`);
      if (/GITHUB_ENV|GITHUB_PATH|NODE_OPTIONS/i.test(text)) problems.push("the publish job mentions GITHUB_ENV, GITHUB_PATH or NODE_OPTIONS");
      if (Object.keys(job.env ?? {}).sort().join() !== PUBLISH_ENV_KEYS.join()) problems.push(`the publish job env keys are not exactly ${PUBLISH_ENV_KEYS.join(", ")}`);
      if (/working-directory/.test(text)) problems.push("the publish job sets a working-directory");
      const tokenIds = [job.steps?.at(-2), job.steps?.at(-1)];
      for (const step of job.steps ?? []) {
        if (step.uses !== undefined && !PUBLISH_USES.includes(String(step.uses).split(" ")[0] ?? "")) problems.push(`the publish job runs ${step.uses}, outside its exact uses allowlist`);
        const keys = Object.keys(step.env ?? {}).join();
        if (tokenIds.includes(step) ? keys !== "NODE_AUTH_TOKEN" : step.env !== undefined) problems.push(`step "${step.name}" has env keys [${keys}], outside the exact allowlist`);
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
  if (!(needs.includes("gate") && needs.includes("package"))) problems.push("the publish job does not need gate and package");
  const first = armed ? 0 : -1;
  if (armed) {
    if (steps[0]?.uses !== undefined || runOf(steps[0]) !== REFUSAL_RUN)
      problems.push("the fail-closed refusal is not the publish job's first step");
  }
  if (!armed) {
    const anyRun = Object.values(doc.jobs).flatMap((j: any) => (j.steps ?? []).map(runOf));
    if (!anyRun.some((run) => run.includes(G3_MARKER))) problems.push(`the refusal is gone but no step runs ${G3_MARKER} (G3, OCORE-19)`);
    const finalize = (doc.jobs.finalize?.steps ?? []).map(runOf).join("\n");
    if (!(finalize.includes("git tag") && finalize.includes("^{commit}")))
      problems.push("the refusal is gone but there is no finalize job that creates the tag and asserts its peeled commit (OCORE-20)");
  }
  const body = steps.slice(first + 1);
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
