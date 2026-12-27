// The structural scanner over .github/workflows/release-verify.yml (OCORE-19). Like
// release-workflow-scan.ts it scans the PARSED document. Every rule is mutated red in
// test/ocore19-verify-workflow.test.ts.
import { CANDIDATE_STAGE_STEP_NAME } from "../scripts/check-candidate-declaration.mjs";
import { VERIFY_USES, yamlKeyProblems } from "./workflow-scan-common";
export { VERIFY_USES } from "./workflow-scan-common";

/** The first step and the proof step's run text, byte for byte, like G3's: verify's green is the only gate in front of finalize's tag. */
export const REFUSE_RUN = "# %q makes a value one line, and a literal % would start an escape sequence.\nsafe() { local q; q=\"$(printf '%q' \"$1\")\"; printf '%s' \"${q//%/%25}\"; }\nif [[ \"$REF\" != \"refs/heads/main\" ]]; then\n  echo \"::error::release-verify.yml must be dispatched from main, not $(safe \"$REF\")\"\n  exit 1\nfi\nif ! [[ $RUN_ID =~ ^[1-9][0-9]{0,17}$ ]]; then\n  echo \"::error::run_id $(safe \"$RUN_ID\") is not a plain positive integer\"\n  exit 1\nfi\nif ! [[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]]; then\n  echo \"::error::version $(safe \"$VERSION\") is not X.Y.Z or X.Y.Z-rc.N\"\n  exit 1\nfi\nif [ -n \"$CANDIDATE_RUN_ID\" ] && ! [[ $CANDIDATE_RUN_ID =~ ^[1-9][0-9]{0,17}$ ]]; then\n  echo \"::error::candidate_run_id $(safe \"$CANDIDATE_RUN_ID\") is not a plain positive integer\"\n  exit 1\nfi\n";
export const PROVE_RUN = "gh api \"repos/$REPO/actions/runs/$RUN_ID\" > run.json\ngh api \"repos/$REPO/actions/runs/$RUN_ID/jobs?per_page=100\" > jobs.json\nenv -u GH_TOKEN node scripts/prove-staging-run.mjs --run-json run.json --jobs-json jobs.json --run-id \"$RUN_ID\" --repo \"$REPO\" | tee proof.txt\ngrep -E '^proven_sha=' proof.txt >> \"$GITHUB_OUTPUT\"\n";
/** finalize's two run steps, byte for byte (OCORE-20b1, OCORE-43): the tag is created at the bound commit and its remote peel is asserted. */
export const FINALIZE_CHECK_RUN = "[[ $PROVEN =~ ^[0-9a-f]{40}$ ]] || { echo \"::error::the verified run's tag_sha is empty or not 40 hex characters\"; exit 1; }\ntest \"$(git rev-parse HEAD)\" = \"$PROVEN\"\n";
export const FINALIZE_TAG_RUN = "[[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]] || { echo \"::error::version is not X.Y.Z or X.Y.Z-rc.N\"; exit 1; }\ngit tag \"v$VERSION\" \"$PROVEN\"\nauth=\"$(printf 'x-access-token:%s' \"$GH_TOKEN\" | base64 | tr -d '\\n')\"\necho \"::add-mask::$auth\"\nGIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0=\"AUTHORIZATION: basic $auth\" git push origin \"refs/tags/v$VERSION\"\ngit tag -d \"v$VERSION\"\ngit fetch --no-tags origin \"+refs/tags/v$VERSION:refs/tags/v$VERSION\"\ntest \"$(git rev-parse \"refs/tags/v$VERSION^{commit}\")\" = \"$PROVEN\" || { echo \"::error::the remote tag v$VERSION does not peel to the bound commit\"; exit 1; }\necho \"tag v$VERSION peels to the bound commit\"\n";
/**
 * OCORE-43 (DEC-317 (a13) Q2 A): the step that names the tag's commit. When the staging run
 * carries the stored candidate's receipt, the tag is at the candidate's own SHA S, bound to the
 * published bytes; when it does not, the tag is at the verified staging run's SHA M. Pinned byte
 * for byte, so a missing verification or a tag at a guessed commit cannot stay green.
 */
export const RECEIPT_RUN = "# The declaration is cross-checked against the staging run's own jobs payload: the\n# package job's stored-candidate step concluded success or skipped, and that record\n# cannot expire. Neither direction is trusted on the input alone.\nnode scripts/check-candidate-declaration.mjs --jobs-json jobs.json --candidate-run-id \"$CANDIDATE_RUN_ID\" > declaration.txt\ngrep -qx 'declared' declaration.txt || grep -qx 'not-declared' declaration.txt || { echo \"::error::the declaration cross-check printed neither declared nor not-declared; refusing\"; exit 1; }\nif [ -n \"$CANDIDATE_RUN_ID\" ]; then\n  artifacts=\"$(gh api \"repos/$REPO/actions/runs/$RUN_ID/artifacts?per_page=100\" --jq '.artifacts[].name')\"\n  printf '%s\\n' \"$artifacts\" | grep -qx 'release-candidate-receipt' || { echo \"::error::the staging run staged a stored candidate but its receipt artifact is gone; refusing to tag $PROVEN in its place\"; exit 1; }\n  artifact_id=\"$(gh api \"repos/$REPO/actions/runs/$RUN_ID/artifacts?per_page=100\" --jq '.artifacts[] | select(.name == \"release-candidate-receipt\") | .id')\"\n  mkdir -p release-receipt\n  gh api \"repos/$REPO/actions/artifacts/$artifact_id/zip\" > release-receipt.zip\n  unzip -q release-receipt.zip -d release-receipt\n  tag_sha=\"$(node scripts/verify-release-receipt.mjs --receipt release-receipt/candidate-receipt.json --spec \"@opum-ai/core@$VERSION\" --candidate-run-id \"$CANDIDATE_RUN_ID\" --staging-sha \"$PROVEN\" | grep -E '^tag_sha=' | cut -d= -f2)\"\n  echo \"tag_sha=$tag_sha\" >> \"$GITHUB_OUTPUT\"\n  echo \"the tag is at the candidate's commit $tag_sha; npm provenance documents the publish run at $PROVEN\" >> \"$GITHUB_STEP_SUMMARY\"\nelse\n  echo \"tag_sha=$PROVEN\" >> \"$GITHUB_OUTPUT\"\n  echo \"the tag is at the staging run's commit $PROVEN (no candidate was declared for the staging run)\" >> \"$GITHUB_STEP_SUMMARY\"\nfi\n";
export const RECEIPT_ENV = {
  GH_TOKEN: "${{ github.token }}",
  REPO: "${{ github.repository }}",
  RUN_ID: "${{ inputs.run_id }}",
  VERSION: "${{ inputs.version }}",
  PROVEN: "${{ steps.prove.outputs.proven_sha }}",
  CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
};
export const JOB_KEYS = ["name", "needs", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"];
const STEP_KEYS = ["name", "id", "uses", "with", "shell", "env", "run"];
const VERSION_RE = "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$";
const RUN_ID_RE = "^[1-9][0-9]{0,17}$";

type Step = Record<string, any>;
const runOf = (step: Step | undefined) => String(step?.run ?? "");

/** Each verify step's EXACT key set, by index: an env on checkout or setup-node (GIT_CONFIG_*, LD_PRELOAD, ...) would run foreign code before G3. */
export const STEP_KEY_SETS: string[][] = [
  ["env", "name", "run", "shell"],
  ["uses", "with"],
  ["uses", "with"],
  ["env", "id", "name", "run", "shell"],
  ["env", "name", "run", "shell"],
  ["env", "id", "name", "run", "shell"],
];

/** `jobs` is the exact set of job names: verify and finalize (OCORE-20b1). */
export function verifyWorkflowProblems(source: string, { jobs: expectedJobs = ["verify", "finalize"] }: { jobs?: string[] } = {}): string[] {
  const problems: string[] = yamlKeyProblems(source);
  const doc = Bun.YAML.parse(source) as Record<string, any>;
  const whole = JSON.stringify(doc);
  // Nothing in this workflow reads a secret, mints a token, names an environment or stages anything.
  if (/secrets/i.test(whole)) problems.push("a secret is read");
  if (/id-token/i.test(whole)) problems.push("id-token appears");
  if (/"environment"/.test(whole)) problems.push("an environment is named");
  if (/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN/i.test(whole)) problems.push("an npm token variable appears");
  if (/\bnpm (stage )?publish\b/.test(whole)) problems.push("an npm publish or stage appears");
  if (/BASH_ENV|NODE_OPTIONS|GITHUB_ENV|GITHUB_PATH/i.test(whole)) problems.push("BASH_ENV, NODE_OPTIONS, GITHUB_ENV or GITHUB_PATH appears");
  if (/self-hosted/.test(whole)) problems.push("a self-hosted runner");
  if (doc.env !== undefined) problems.push("the workflow has a workflow-level env");
  if (doc.defaults !== undefined) problems.push("the workflow has workflow-level defaults");
  if (JSON.stringify(doc.permissions) !== '{"contents":"read"}') problems.push("workflow-level permissions are not exactly contents: read");
  if (Object.keys(doc.on ?? {}).join() !== "workflow_dispatch") problems.push("trigger is not workflow_dispatch only");
  const inputs = doc.on?.workflow_dispatch?.inputs ?? {};
  if (Object.keys(inputs).join() !== "run_id,version,candidate_run_id") problems.push("the dispatch inputs are not exactly run_id, version and candidate_run_id");
  for (const name of ["run_id", "version"]) {
    const input = inputs[name];
    if (input?.type !== "string" || input?.required !== true) problems.push(`input ${name} is not a required string`);
  }
  // OCORE-43 B4: the candidate declaration is optional, and only the operator's dispatch sets it.
  if (inputs.candidate_run_id?.type !== "string" || inputs.candidate_run_id?.default !== "") problems.push("input candidate_run_id is not an optional string defaulting to empty");

  const jobs: Record<string, any> = doc.jobs ?? {};
  if (Object.keys(jobs).sort().join() !== [...expectedJobs].sort().join()) problems.push(`the job names are [${Object.keys(jobs).join(", ")}], not exactly [${expectedJobs.join(", ")}]`);
  for (const [name, job] of Object.entries(jobs)) {
    const extra = Object.keys(job).filter((key) => !JOB_KEYS.includes(key));
    if (extra.length) problems.push(`job ${name} carries keys outside the allowlist: ${extra.join(", ")}`);
    if (job["runs-on"] !== "ubuntu-latest") problems.push(`job ${name} runs-on is ${JSON.stringify(job["runs-on"])}, not exactly "ubuntu-latest"`);
    if ("continue-on-error" in job) problems.push(`job ${name} has continue-on-error`);
    if (job.uses !== undefined) problems.push(`job ${name} is a reusable-workflow call (uses:)`);
    if (/\b(always|cancelled|failure)\s*\(/.test(JSON.stringify(job))) problems.push(`job ${name} uses a status-function condition`);
    // contents: write belongs to `finalize` alone, which must need verify (OCORE-20 adds it).
    const writes = Object.entries(job.permissions ?? {}).filter(([, level]) => level !== "read");
    if (writes.length) {
      const only = writes.length === 1 && writes[0]![0] === "contents" && writes[0]![1] === "write";
      if (!(name === "finalize" && only && [job.needs].flat().includes("verify"))) problems.push(`job ${name} holds a non-read permission (${writes.map(([k, v]) => `${k}: ${v}`).join(", ")}); only finalize, needing verify, may hold contents: write`);
    }
    for (const step of job.steps ?? []) {
      const stepExtra = Object.keys(step).filter((key) => !STEP_KEYS.includes(key));
      if (stepExtra.length) problems.push(`step "${step.name}" carries keys outside the allowlist: ${stepExtra.join(", ")}`);
      if (step.uses !== undefined && !VERIFY_USES.includes(String(step.uses).split(" ")[0] ?? "")) problems.push(`${step.uses} is outside the uses allowlist`);
      if (step.run !== undefined && step.shell !== "bash") problems.push(`step "${step.name}" has no shell: bash (pipefail)`);
      if (runOf(step).includes("${{")) problems.push(`step "${step.name}" interpolates an expression into run:`);
    }
  }

  const verify = jobs.verify;
  if (verify === undefined) return [...problems, "there is no verify job"];
  if (JSON.stringify(verify.permissions) !== '{"contents":"read","actions":"read"}') problems.push("the verify job permissions are not exactly contents: read and actions: read");
  if (verify.needs !== undefined) problems.push("the verify job has needs");
  const steps: Step[] = verify.steps ?? [];
  steps.forEach((step, index) => {
    const keys = Object.keys(step).filter((key) => !(key === "name" && STEP_KEY_SETS[index]?.[0] === "uses")).sort().join();
    const expected = STEP_KEY_SETS[index]?.join();
    if (expected !== undefined && keys !== expected) problems.push(`verify step ${index} has keys [${keys}], not exactly [${expected}] (no env on checkout or setup-node)`);
  });
  const refuse = runOf(steps[0]);
  if (!(refuse.includes('"$REF" != "refs/heads/main"') && steps[0]?.env?.REF === "${{ github.ref }}")) problems.push("the main refusal is not the verify job's first step");
  if (!refuse.includes(`[[ $RUN_ID =~ ${RUN_ID_RE} ]]`)) problems.push("the run_id grammar is not checked in the first step");
  if (!refuse.includes(`[[ $CANDIDATE_RUN_ID =~ ${RUN_ID_RE} ]]`)) problems.push("the candidate_run_id grammar is not checked in the first step");
  if (!refuse.includes(`[[ $VERSION =~ ${VERSION_RE} ]]`)) problems.push("the version grammar is not checked in the first step");
  if (JSON.stringify(Object.keys(steps[0]?.env ?? {})) !== '["REF","RUN_ID","VERSION","CANDIDATE_RUN_ID"]') problems.push("the first step env keys are not exactly REF, RUN_ID, VERSION and CANDIDATE_RUN_ID");
  if (!/actions\/checkout/.test(steps[1]?.uses ?? "") || steps[1]?.with?.["persist-credentials"] !== false) problems.push("the checkout does not follow the refusal with persist-credentials: false");
  // Exactly six steps, in order, each pinned: nothing can be inserted, swapped or softened.
  if (steps.length !== 6) problems.push(`the verify job has ${steps.length} steps, expected exactly 6`);
  const kinds = steps.map((step) => (step.uses ? String(step.uses).split("@")[0] : "run")).join();
  if (kinds !== "run,actions/checkout,actions/setup-node,run,run,run") problems.push(`the verify steps are [${kinds}], not run,checkout,setup-node,run,run,run`);
  if (refuse !== REFUSE_RUN) problems.push("the first step is not byte for byte its pinned text");
  if (JSON.stringify(steps[0]?.env) !== '{"REF":"${{ github.ref }}","RUN_ID":"${{ inputs.run_id }}","VERSION":"${{ inputs.version }}","CANDIDATE_RUN_ID":"${{ inputs.candidate_run_id }}"}') problems.push("the first step env is not exactly github.ref, inputs.run_id, inputs.version and inputs.candidate_run_id");
  if (JSON.stringify(steps[1]?.with) !== '{"persist-credentials":false}') problems.push("the checkout `with` is not exactly persist-credentials: false (no ref, repository or token)");
  if (JSON.stringify(steps[2]?.with) !== '{"node-version":22}') problems.push("the setup-node `with` is not exactly node-version: 22");
  const prove = steps.findIndex((s) => runOf(s).includes("prove-staging-run.mjs"));
  const g3 = steps.findIndex((s) => runOf(s).includes("verify-attestation.mjs"));
  const receipt = steps.findIndex((s) => runOf(s).includes("verify-release-receipt.mjs"));
  if (!(prove > 1 && g3 > prove)) problems.push("the staging-run proof does not come before G3");
  if (!(receipt > g3)) problems.push("the tag's commit is not bound after G3; the tag must exist only after G3");
  if (receipt !== steps.length - 1) problems.push("the receipt step is not the last verify step");
  if (runOf(steps[prove]) !== PROVE_RUN) problems.push("the proof step is not byte for byte its pinned text (only gh sees the token: env -u GH_TOKEN, no || true)");
  if (!(steps[prove]?.id === "prove" && runOf(steps[prove]).includes('--run-id "$RUN_ID" --repo "$REPO"') && runOf(steps[prove]).includes("grep -E '^proven_sha=' proof.txt"))) problems.push("the proof step does not bind --run-id and --repo and export proven_sha");
  if (JSON.stringify(steps[prove]?.env) !== '{"GH_TOKEN":"${{ github.token }}","REPO":"${{ github.repository }}","RUN_ID":"${{ inputs.run_id }}"}') problems.push("the proof step env is not exactly github.token, github.repository and inputs.run_id");
  if (receipt > -1) {
    if (steps[receipt]?.id !== "receipt") problems.push("the receipt step's id is not receipt");
    if (!runOf(steps[receipt]).includes("check-candidate-declaration.mjs")) problems.push("the receipt step does not run the declaration cross-check");
    if (!runOf(steps[receipt]).includes("--candidate-run-id")) problems.push("the declaration cross-check is not bound to the declared candidate_run_id");
    if (runOf(steps[receipt]) !== RECEIPT_RUN) problems.push("the tag's commit step is not byte for byte its pinned text");
    if (JSON.stringify(steps[receipt]?.env) !== JSON.stringify(RECEIPT_ENV)) problems.push("the receipt step env is not exactly GH_TOKEN, REPO, RUN_ID, VERSION and the proof's proven_sha");
  }
  const g3Run = runOf(steps[g3]);
  if (g3Run !== 'node scripts/verify-attestation.mjs --spec "@opum-ai/core@$VERSION" --proven-sha "$PROVEN"') problems.push("the G3 step is not byte for byte its pinned text");
  if (JSON.stringify(steps[g3]?.env) !== '{"VERSION":"${{ inputs.version }}","PROVEN":"${{ steps.prove.outputs.proven_sha }}"}') problems.push("the G3 step env is not exactly inputs.version and the proof's proven_sha (never an input)");
  if (JSON.stringify(verify.outputs) !== '{"proven_sha":"${{ steps.prove.outputs.proven_sha }}","tag_sha":"${{ steps.receipt.outputs.tag_sha }}"}') problems.push("the verify job outputs are not exactly proven_sha from the proof step and tag_sha from the receipt step");

  if (expectedJobs.includes("finalize")) problems.push(...finalizeProblems(jobs.finalize));
  return problems;
}

/**
 * finalize (OCORE-20b1): the only contents: write job. It needs exactly verify, runs three steps in
 * order (a checkout at the verified SHA, a HEAD check, the tag step), and takes the SHA ONLY from
 * needs.verify.outputs.proven_sha through env. Every key, `with`, env value and run text is pinned.
 */
function finalizeProblems(job: Record<string, any> | undefined): string[] {
  if (job === undefined) return ["there is no finalize job"];
  const problems: string[] = [];
  const PROVEN_EXPR = "${{ needs.verify.outputs.tag_sha }}";
  if (JSON.stringify([job.needs].flat()) !== '["verify"]') problems.push("the finalize job does not need exactly verify");
  if (Object.keys(job).sort().join() !== ["name", "needs", "permissions", "runs-on", "steps", "timeout-minutes"].join()) problems.push("the finalize job keys are not exactly name, needs, runs-on, timeout-minutes, permissions, steps");
  if (JSON.stringify(job.permissions) !== '{"contents":"write"}') problems.push("the finalize permissions are not exactly contents: write");
  const steps: Step[] = job.steps ?? [];
  if (steps.length !== 3) problems.push(`the finalize job has ${steps.length} steps, expected exactly 3`);
  const wantKeys = [["uses", "with"], ["env", "name", "run", "shell"], ["env", "name", "run", "shell"]];
  steps.forEach((step, i) => {
    if (wantKeys[i] !== undefined && Object.keys(step).sort().join() !== wantKeys[i]!.join()) problems.push(`finalize step ${i} has keys [${Object.keys(step).sort()}], not exactly [${wantKeys[i]}]`);
    if (step.if !== undefined) problems.push(`finalize step ${i} has an if:`);
  });
  if (!/^actions\/checkout@[0-9a-f]{40}( |$)/.test(steps[0]?.uses ?? "")) problems.push("the finalize first step is not the pinned checkout");
  if (JSON.stringify(steps[0]?.with) !== JSON.stringify({ ref: PROVEN_EXPR, "persist-credentials": false })) problems.push("the finalize checkout `with` is not exactly ref: needs.verify.outputs.tag_sha and persist-credentials: false");
  if (runOf(steps[1]) !== FINALIZE_CHECK_RUN) problems.push("the finalize HEAD check is not byte for byte its pinned text");
  if (JSON.stringify(steps[1]?.env) !== JSON.stringify({ PROVEN: PROVEN_EXPR })) problems.push("the finalize HEAD check env is not exactly PROVEN from needs.verify.outputs.tag_sha");
  if (runOf(steps[2]) !== FINALIZE_TAG_RUN) problems.push("the finalize tag step is not byte for byte its pinned text (real ^{commit} peel against $PROVEN)");
  if (JSON.stringify(steps[2]?.env) !== JSON.stringify({ GH_TOKEN: "${{ github.token }}", VERSION: "${{ inputs.version }}", PROVEN: PROVEN_EXPR })) problems.push("the finalize tag step env is not exactly github.token, inputs.version and PROVEN from needs.verify.outputs.tag_sha (never an input or a ref)");
  // The tag SHA comes from the verified receipt alone.
  if ((JSON.stringify(job).match(/needs\.verify\.outputs\.tag_sha/g) ?? []).length !== 3) problems.push("needs.verify.outputs.tag_sha appears in finalize other than in the checkout ref and the two PROVEN envs");
  if (/needs\.verify\.outputs\.proven_sha/.test(JSON.stringify(job))) problems.push("finalize reads needs.verify.outputs.proven_sha: the tag's commit comes from needs.verify.outputs.tag_sha alone");
  if (/github\.(sha|ref|event|head_ref)|steps\./.test(JSON.stringify(job))) problems.push("finalize reads github.sha, github.ref, github.event or a step output: the tag SHA comes only from needs.verify.outputs.tag_sha");
  if (/inputs\./.test(JSON.stringify({ ...job, steps: steps.map((step) => ({ ...step, env: { ...step.env, VERSION: undefined } })) }))) problems.push("finalize reads an input other than inputs.version");
  return problems;
}
