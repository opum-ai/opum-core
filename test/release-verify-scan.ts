// The structural scanner over .github/workflows/release-verify.yml (OCORE-19). Like
// release-workflow-scan.ts it scans the PARSED document. Every rule is mutated red in
// test/ocore19-verify-workflow.test.ts.
import { PUBLISH_USES } from "./release-workflow-scan";

/** The only actions this workflow may run, at their pinned SHAs (checkout and setup-node). */
export const VERIFY_USES = PUBLISH_USES.filter((uses) => !uses.startsWith("actions/download-artifact"));
/** The first step and the proof step's run text, byte for byte, like G3's: verify's green is the only gate in front of finalize's tag. */
export const REFUSE_RUN = "# %q makes a value one line, and a literal % would start an escape sequence.\nsafe() { local q; q=\"$(printf '%q' \"$1\")\"; printf '%s' \"${q//%/%25}\"; }\nif [[ \"$REF\" != \"refs/heads/main\" ]]; then\n  echo \"::error::release-verify.yml must be dispatched from main, not $(safe \"$REF\")\"\n  exit 1\nfi\nif ! [[ $RUN_ID =~ ^[1-9][0-9]{0,17}$ ]]; then\n  echo \"::error::run_id $(safe \"$RUN_ID\") is not a plain positive integer\"\n  exit 1\nfi\nif ! [[ $VERSION =~ ^1\\.0\\.0(-rc\\.[1-9][0-9]*)?$ ]]; then\n  echo \"::error::version $(safe \"$VERSION\") is not 1.0.0 or 1.0.0-rc.N\"\n  exit 1\nfi\n";
export const PROVE_RUN = "gh api \"repos/$REPO/actions/runs/$RUN_ID\" > run.json\nenv -u GH_TOKEN node scripts/prove-staging-run.mjs --run-json run.json --run-id \"$RUN_ID\" --repo \"$REPO\" | tee proof.txt\ngrep -E '^proven_sha=' proof.txt >> \"$GITHUB_OUTPUT\"\n";
export const JOB_KEYS = ["name", "needs", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"];
const STEP_KEYS = ["name", "id", "uses", "with", "shell", "env", "run"];
const VERSION_RE = "^1\\.0\\.0(-rc\\.[1-9][0-9]*)?$";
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
];

/** `jobs` is the exact set of job names; OCORE-20 widens it to verify and finalize in its own change. */
export function verifyWorkflowProblems(source: string, { jobs: expectedJobs = ["verify"] }: { jobs?: string[] } = {}): string[] {
  const problems: string[] = [];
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
  if (Object.keys(inputs).join() !== "run_id,version") problems.push("the dispatch inputs are not exactly run_id and version");
  for (const [name, input] of Object.entries<any>(inputs))
    if (input?.type !== "string" || input?.required !== true) problems.push(`input ${name} is not a required string`);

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
  if (!refuse.includes(`[[ $VERSION =~ ${VERSION_RE} ]]`)) problems.push("the version grammar is not checked in the first step");
  if (JSON.stringify(Object.keys(steps[0]?.env ?? {})) !== '["REF","RUN_ID","VERSION"]') problems.push("the first step env keys are not exactly REF, RUN_ID and VERSION");
  if (!/actions\/checkout/.test(steps[1]?.uses ?? "") || steps[1]?.with?.["persist-credentials"] !== false) problems.push("the checkout does not follow the refusal with persist-credentials: false");
  // Exactly five steps, in order, each pinned: nothing can be inserted, swapped or softened.
  if (steps.length !== 5) problems.push(`the verify job has ${steps.length} steps, expected exactly 5`);
  const kinds = steps.map((step) => (step.uses ? String(step.uses).split("@")[0] : "run")).join();
  if (kinds !== "run,actions/checkout,actions/setup-node,run,run") problems.push(`the verify steps are [${kinds}], not run,checkout,setup-node,run,run`);
  if (refuse !== REFUSE_RUN) problems.push("the first step is not byte for byte its pinned text");
  if (JSON.stringify(steps[0]?.env) !== '{"REF":"${{ github.ref }}","RUN_ID":"${{ inputs.run_id }}","VERSION":"${{ inputs.version }}"}') problems.push("the first step env is not exactly github.ref, inputs.run_id and inputs.version");
  if (JSON.stringify(steps[1]?.with) !== '{"persist-credentials":false}') problems.push("the checkout `with` is not exactly persist-credentials: false (no ref, repository or token)");
  if (JSON.stringify(steps[2]?.with) !== '{"node-version":22}') problems.push("the setup-node `with` is not exactly node-version: 22");
  const prove = steps.findIndex((s) => runOf(s).includes("prove-staging-run.mjs"));
  const g3 = steps.findIndex((s) => runOf(s).includes("verify-attestation.mjs"));
  if (!(prove > 1 && g3 > prove)) problems.push("the staging-run proof does not come before G3");
  if (g3 !== steps.length - 1) problems.push("G3 is not the last verify step");
  if (runOf(steps[prove]) !== PROVE_RUN) problems.push("the proof step is not byte for byte its pinned text (only gh sees the token: env -u GH_TOKEN, no || true)");
  if (!(steps[prove]?.id === "prove" && runOf(steps[prove]).includes('--run-id "$RUN_ID" --repo "$REPO"') && runOf(steps[prove]).includes("grep -E '^proven_sha=' proof.txt"))) problems.push("the proof step does not bind --run-id and --repo and export proven_sha");
  if (JSON.stringify(steps[prove]?.env) !== '{"GH_TOKEN":"${{ github.token }}","REPO":"${{ github.repository }}","RUN_ID":"${{ inputs.run_id }}"}') problems.push("the proof step env is not exactly github.token, github.repository and inputs.run_id");
  const g3Run = runOf(steps[g3]);
  if (g3Run !== 'node scripts/verify-attestation.mjs --spec "@opum-ai/core@$VERSION" --proven-sha "$PROVEN"') problems.push("the G3 step is not byte for byte its pinned text");
  if (JSON.stringify(steps[g3]?.env) !== '{"VERSION":"${{ inputs.version }}","PROVEN":"${{ steps.prove.outputs.proven_sha }}"}') problems.push("the G3 step env is not exactly inputs.version and the proof's proven_sha (never an input)");
  if (JSON.stringify(verify.outputs) !== '{"proven_sha":"${{ steps.prove.outputs.proven_sha }}"}') problems.push("the verify job outputs are not exactly proven_sha from the proof step");
  return problems;
}
