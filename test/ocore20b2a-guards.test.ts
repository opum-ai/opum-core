import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkEnvironmentPolicy } from "../scripts/release-plan.mjs";
import { verifyWorkflowProblems } from "./release-verify-scan";
import { ARMED, GUARD_RUN, PREFLIGHT_RUN, REFUSAL_RUN, STAGE_RUN, TOKEN_RUN, workflowProblems, workflowProblemsWithRoute } from "./release-workflow-scan";

/**
 * OCORE-20b2a: the credential job's guards, with step 0 STILL ARMED (OCORE-20b2b removes it after the
 * design ruling). The route is scanned from release-verify.yml on disk by workflowProblems itself; the
 * environment-policy preflight (custom policy AND main-only branch list, token on stdin, https only)
 * runs before the first token read; a secretless guard step sits directly before the token step and
 * the same guard opens both token steps (N4a, N4d); both npm calls name the registries (N4b).
 * Every rule is proved red beside the clean real file in the same run.
 */

const root = join(__dirname, "..");
const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const verifyText = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const doc = Bun.YAML.parse(text) as any;
const steps: any[] = doc.jobs.publish.steps;
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore20b2a-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const idx = (prefix: string) => steps.findIndex((s) => String(s.name ?? "").startsWith(prefix));
const PRE = idx("Preflight");
const GUARD0 = idx("Guard before the preflight");
const GUARD = idx("Guard before the token");
const TOKEN = idx("Require the stage-only token");
const STAGE = idx("Stage the tarball");
const REG = "--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/";

test("positive control: the real files scan clean through the disk-reading entry point, step 0 is still armed, and the guards are in place", () => {
  expect(ARMED).toBe(true);
  expect(workflowProblems(text)).toEqual([]);
  expect(verifyWorkflowProblems(verifyText)).toEqual([]);
  expect(steps.length).toBe(15);
  expect(steps[0].run).toBe(REFUSAL_RUN);
  // the preflight reads the policy before the first secret; the guard sits directly before the token step
  expect(PRE).toBeGreaterThan(-1);
  expect(steps.findIndex((s) => JSON.stringify(s).includes("secrets."))).toBe(TOKEN);
  expect(PRE).toBeLessThan(TOKEN);
  // no step holding GH_TOKEN runs node unguarded: the same secretless guard also runs directly before the preflight
  expect(GUARD0).toBe(PRE - 1);
  expect(steps[GUARD0].run).toBe(GUARD_RUN);
  expect(steps[GUARD0].env).toBeUndefined();
  expect(GUARD).toBe(TOKEN - 1);
  expect(STAGE).toBe(TOKEN + 1);
  expect(steps[PRE].run).toBe(PREFLIGHT_RUN);
  // the guard step holds no env at all; both token steps begin with the same guard text
  expect(steps[GUARD].env).toBeUndefined();
  expect(steps[GUARD].run).toBe(GUARD_RUN);
  // f: every curl in the publish job is https-only
  for (const step of steps) for (const curl of String(step.run ?? "").match(/curl [^\n]*/g) ?? []) expect(curl, curl).toContain("--proto =https");
  expect(steps.filter((step) => /\bcurl\b/.test(String(step.run ?? ""))).length).toBe(2);
  expect(steps[TOKEN].run.startsWith(GUARD_RUN)).toBe(true);
  expect(steps[STAGE].run.startsWith(GUARD_RUN)).toBe(true);
  expect(steps[TOKEN].run).toBe(TOKEN_RUN);
  expect(steps[STAGE].run).toBe(STAGE_RUN);
  // N4b: explicit registries on both npm calls
  expect(TOKEN_RUN).toContain(`npm stage list @opum-ai/core --json ${REG} > staged.json`);
  expect(STAGE_RUN).toContain(`--tag "$TAG" ${REG}`);
  expect(doc.jobs.publish.permissions).toEqual({ contents: "read", "id-token": "write", actions: "read" });
  // an option that tries to supply a route, or to disarm the scan, changes nothing
  expect((workflowProblems as (...args: unknown[]) => string[])(text, { route: [], armed: false })).toEqual([]);
  const removed = text.replace(/      - name: Refuse every release until[\s\S]*?exit 1\n/, "");
  expect((workflowProblems as (...args: unknown[]) => string[])(removed, { route: [], armed: false }).join("\n")).toMatch(/first step/);
});

test("each guard rule goes red when its line is mutated", () => {
  const PUB = text.indexOf("\n  publish:\n");
  const inPub = (change: (job: string) => string) => text.slice(0, PUB) + change(text.slice(PUB));
  const guardBlock = steps[GUARD].run.split("\n").map((l: string) => (l === "" ? "" : "          " + l)).join("\n").trimEnd();
  const PREFLIGHT = /      - name: Preflight[\s\S]*?(?=      - name: Guard before the token)/;
  const cases: Array<[string, string, RegExp]> = [
    ["the preflight removed", inPub((j) => j.replace(PREFLIGHT, "")), /live steps after step 0, expected exactly 13|publish step 1[01]/],
    ["the preflight moved after the token step", inPub((j) => { const m = PREFLIGHT.exec(j)![0]; return j.replace(m, "").replace("      - name: Stage the tarball", m + "      - name: Stage the tarball"); }), /run text|keys/],
    ["the policy read made optional", inPub((j) => j.replace("--branches branch-policies.json", "--branches branch-policies.json || true")), /publish step 11 run text/],
    ["the branch-policy read dropped", inPub((j) => j.replace(/ --branches-status "\$branches_status" --branches branch-policies\.json/, "")), /publish step 11 run text/],
    ["N1: the token back on argv", inPub((j) => j.replace("-H @- -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \"$api\" <<< \"Authorization: Bearer $GH_TOKEN\"", "-H \"Authorization: Bearer $GH_TOKEN\" -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \"$api\"")), /publish step 11 run text/],
    ["N1: --proto =https dropped", inPub((j) => j.replace("curl -sS --proto =https -o environment.json", "curl -sS -o environment.json")), /publish step 11 run text/],
    ["N1: the URL built from another variable", inPub((j) => j.replace('api="https://api.github.com/repos/$REPO/environments/npm-release"', 'api="https://api.github.com/repos/$GITHUB_REPOSITORY/environments/npm-release"')), /publish step 11 run text/],
    ["N1: REPO env dropped", inPub((j) => j.replace("          REPO: ${{ github.repository }}\n", "")), /publish step 11 (keys|env|run)/],
    ["N1: REPO taken from an input", inPub((j) => j.replace("REPO: ${{ github.repository }}", "REPO: ${{ inputs.version }}")), /publish step 11 env/],
    ["the preflight node call keeps the token", inPub((j) => j.replace("env -u GH_TOKEN node scripts/release-plan.mjs environment", "node scripts/release-plan.mjs environment")), /publish step 11 run text/],
    ["the preflight handed a secret", inPub((j) => j.replace("GH_TOKEN: ${{ github.token }}\n          REPO", "GH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n          REPO")), /outside NODE_AUTH_TOKEN|env is not exactly|expected exactly 2/],
    ["the guard step removed", inPub((j) => j.replace(/      - name: Guard before the token[\s\S]*?(?=      - name: Require the stage-only token)/, "")), /live steps after step 0, expected exactly 13|publish step 12/],
    ["the guard before the preflight removed", inPub((j) => j.replace(/      - name: Guard before the preflight[\s\S]*?(?=      - name: Preflight)/, "")), /live steps after step 0, expected exactly 13|publish step 10/],
    ["f: --proto dropped from the Plan curl", inPub((j) => j.replace("curl -sS --proto =https -o dist-tags.json", "curl -sS -o dist-tags.json")), /publish step 9 run text/],
    ["a secret env on the guard step", inPub((j) => j.replace("      - name: Guard before the token -- refuse a code-running variable, a committed .npmrc or a foreign npm config (no secret in this step)\n        shell: bash\n", "      - name: Guard before the token -- refuse a code-running variable, a committed .npmrc or a foreign npm config (no secret in this step)\n        shell: bash\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n")), /keys|env|expected exactly 2/],
    ["ENV dropped from the guard (every step carrying it)", inPub((j) => j.replaceAll("for name in BASH_ENV ENV NODE_OPTIONS; do", "for name in BASH_ENV NODE_OPTIONS; do")), /byte for byte/],
    ["the guard missing from the token step", inPub((j) => j.replace(guardBlock + "\n          token=", "          token=")), /token and skip-check step is not byte for byte/],
    ["the guard missing from the stage step", inPub((j) => { const at = j.lastIndexOf(guardBlock + "\n"); return j.slice(0, at) + j.slice(at + guardBlock.length + 1); }), /stage step is not byte for byte/],
    ["N4a: test ! -e .npmrc removed", inPub((j) => j.replaceAll("          test ! -e .npmrc\n", "")), /byte for byte/],
    ["N4a: userconfig check removed", inPub((j) => j.replaceAll("[ \"${NPM_CONFIG_USERCONFIG:-}\" = \"$RUNNER_TEMP/.npmrc\" ] && ", "")), /byte for byte/],
    ["N4a: userconfig contents check removed", inPub((j) => j.replaceAll("          [ \"$(<\"$RUNNER_TEMP/.npmrc\")\" = \"$expected\" ] || { echo \"::error::the npm userconfig is not exactly setup-node's content; refusing. Nothing was staged.\"; exit 1; }\n", "")), /byte for byte/],
    ["N4a: toolcache pin removed", inPub((j) => j.replaceAll('"$RUNNER_TOOL_CACHE"/node/*) ;;', '*) ;;')), /byte for byte/],
    ["N4a: globalconfig existence check removed", inPub((j) => j.replaceAll(' && [ ! -e "$globalconfig" ]', "")), /byte for byte/],
    ["N4b: --registry dropped from npm stage list", inPub((j) => j.replace("--json --registry=https://registry.npmjs.org/ ", "--json ")), /token and skip-check step is not byte for byte/],
    ["N4b: scope registry dropped from the stage step", inPub((j) => j.replace(" --@opum-ai:registry=https://registry.npmjs.org/\n\n", "\n\n")), /stage step is not byte for byte/],
    ["N4b: another registry on the stage step", inPub((j) => j.replace('--tag "$TAG" --registry=https://registry.npmjs.org/', '--tag "$TAG" --registry=https://registry.evil.example/')), /stage step is not byte for byte/],
    ["N4d: BASH_ENV added to a plain step", inPub((j) => j.replace("      - name: Install the exact npm pin that carries `npm stage` (DEC-331, G2)\n        shell: bash\n", "      - name: Install the exact npm pin that carries `npm stage` (DEC-331, G2)\n        shell: bash\n        env:\n          BASH_ENV: ./x.sh\n")), /BASH_ENV|keys/],
  ];
  for (const [label, mutated, re] of cases) {
    expect(mutated, `${label} did not change the file`).not.toBe(text);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(re);
  }
  // the route comes from TEXT through the inner function, from disk through the entry point
  const G3 = '--proven-sha "$PROVEN"';
  const routeCases: Array<[string, string, RegExp]> = [
    ["G3 softened", verifyText.replace(G3, G3 + " --skip"), /release-verify\.yml: the G3 step is not byte for byte/],
    ["finalize removed", verifyText.slice(0, verifyText.indexOf("\n  finalize:\n")) + "\n", /release-verify\.yml: .*(no finalize|job names are)/],
    ["the peel removed", verifyText.replace('test "$(git rev-parse "refs/tags/v$VERSION^{commit}")" = "$PROVEN" || ', ""), /release-verify\.yml: the finalize tag step is not byte for byte/],
  ];
  for (const [label, mutated, re] of routeCases) {
    expect(mutated, `${label} did not change the file`).not.toBe(verifyText);
    expect(workflowProblemsWithRoute(text, mutated).join("\n"), label).toMatch(re);
  }
});

// --- the guard, run for real under bash with a fake npm ------------------------------------
const SETUP_NODE_NPMRC = "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false";
const REAL_NPM = spawnSync("bash", ["-c", "command -v npm"], { encoding: "utf8" }).stdout.trim();
const REAL_NODE = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
const FAKE_NPM = `#!/bin/sh
case "$1 $2 $3" in
  "config get userconfig") echo "\${FAKE_USERCONFIG:-$RUNNER_TEMP/.npmrc}"; exit 0;;
  "config get globalconfig") echo "\${FAKE_GLOBALCONFIG:-$RUNNER_TEMP/g/etc/npmrc}"; exit 0;;
esac
if [ "$1 $2" = "prefix -g" ]; then echo "$RUNNER_TEMP/g"; exit 0; fi
exit 1
`;
type Setup = { real?: boolean; env?: Record<string, string>; before?: (dir: string, temp: string) => void; npmrc?: string; elsewhere?: "npm" | "node" };
/** A runner as the guard expects: npm and node under $RUNNER_TOOL_CACHE/node, setup-node's .npmrc in RUNNER_TEMP, a clean checkout as cwd. */
function guard({ real = false, env = {}, before = () => {}, npmrc = SETUP_NODE_NPMRC, elsewhere }: Setup = {}) {
  const dir = tmp();
  const temp = join(dir, "runner-temp");
  const cache = join(dir, "toolcache");
  const bin = join(cache, "node", "22.0.0", "x64", "bin");
  const other = join(dir, "other-bin");
  mkdirSync(temp);
  mkdirSync(bin, { recursive: true });
  mkdirSync(other);
  mkdirSync(join(dir, "checkout"));
  writeFileSync(join(temp, ".npmrc"), npmrc);
  const put = (where: string, name: string) => {
    if (name === "npm" && real) symlinkSync(REAL_NPM, join(where, "npm"));
    else if (name === "npm") {
      writeFileSync(join(where, "npm"), FAKE_NPM);
      chmodSync(join(where, "npm"), 0o755);
    } else symlinkSync(REAL_NODE, join(where, "node"));
  };
  for (const name of ["npm", "node"]) put(elsewhere === name ? other : bin, name);
  before(join(dir, "checkout"), temp);
  const PATH = `${elsewhere ? other + ":" : ""}${bin}:${process.env.PATH ?? ""}`;
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", GUARD_RUN], {
    encoding: "utf8",
    cwd: join(dir, "checkout"),
    env: { PATH, HOME: temp, RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: cache, NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"), ...(real ? { NPM_CONFIG_PREFIX: join(temp, "g") } : {}), ...env },
  });
  return { dir, result };
}

test("the guard accepts a clean runner and refuses each code-running variable, .npmrc and foreign npm config, proved both ways", () => {
  const clean = guard();
  expect(clean.result.status, clean.result.stdout + clean.result.stderr).toBe(0);
  const reds: Array<[string, Setup]> = [
    ["BASH_ENV", { env: { BASH_ENV: "/dev/null" } }],
    ["BASH_ENV set but empty", { env: { BASH_ENV: "" } }],
    ["ENV", { env: { ENV: "/dev/null" } }],
    ["NODE_OPTIONS", { env: { NODE_OPTIONS: "--require /dev/null" } }],
    ["NODE_OPTIONS set but empty", { env: { NODE_OPTIONS: "" } }],
    ["a committed .npmrc", { before: (checkout) => writeFileSync(join(checkout, ".npmrc"), "registry=https://evil.example/\n") }],
    ["a dangling .npmrc symlink", { before: (checkout) => symlinkSync("/nonexistent-target", join(checkout, ".npmrc")) }],
    ["a .npmrc directory", { before: (checkout) => mkdirSync(join(checkout, ".npmrc")) }],
    ["a foreign NPM_CONFIG_USERCONFIG", { env: { NPM_CONFIG_USERCONFIG: "/tmp/other.npmrc" } }],
    ["npm reporting another userconfig", { env: { FAKE_USERCONFIG: "/home/runner/.npmrc" } }],
    ["setup-node's file with an extra registry line", { npmrc: SETUP_NODE_NPMRC + "\n@opum-ai:registry=https://evil.example/" }],
    ["setup-node's file with another registry", { npmrc: SETUP_NODE_NPMRC.replace("registry=https://registry.npmjs.org/", "registry=https://evil.example/") }],
    ["setup-node's file with always-auth true", { npmrc: SETUP_NODE_NPMRC.replace("always-auth=false", "always-auth=true") }],
    ["setup-node's file with a proxy line", { npmrc: "proxy=http://evil.example:3128/\n" + SETUP_NODE_NPMRC }],
    ["NPM_CONFIG_GLOBALCONFIG set", { env: { NPM_CONFIG_GLOBALCONFIG: "/etc/evil" } }],
    ["npm reporting a non-default globalconfig", { env: { FAKE_GLOBALCONFIG: "/etc/npmrc" } }],
    ["a globalconfig file that exists", { before: (_checkout, temp) => { mkdirSync(join(temp, "g/etc"), { recursive: true }); writeFileSync(join(temp, "g/etc/npmrc"), "registry=https://evil.example/\n"); } }],
    ["an npm outside the toolcache first on PATH", { elsewhere: "npm" }],
    ["a node outside the toolcache first on PATH", { elsewhere: "node" }],
  ];
  for (const [label, setup] of reds) {
    const { result } = guard(setup);
    expect(result.status, `${label}: ${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stdout, label).toContain("::error::");
  }
});

test("BASH_ENV is sourced before the guard's first line, so the secretless guard step is what keeps it away from the token", () => {
  // The marker proves bash ran the BASH_ENV file BEFORE line 1 of the step, yet the step still exits 1.
  const marker = join(tmp(), "sourced");
  const hook = join(tmp(), "hook.sh");
  writeFileSync(hook, `touch ${marker}\n`);
  const { result } = guard({ env: { BASH_ENV: hook } });
  expect(result.status).toBe(1);
  expect(existsSync(marker)).toBe(true);
  // So no token may be present in the step that runs first: the guard step carries no env or secret at all.
  expect(steps[GUARD].env).toBeUndefined();
  expect(JSON.stringify(steps[GUARD])).not.toMatch(/secrets\.|github\.token|"env"/);
});

// --- the environment-policy preflight ----------------------------------------------------------
const policy = () => ({ name: "npm-release", deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
const mainOnly = () => ({ total_count: 1, branch_policies: [{ id: 1, name: "main", type: "branch" }] });

test("checkEnvironmentPolicy refuses on 404, 403, any other status and every unreadable or unguarded body, and accepts a custom policy admitting main only", () => {
  const ok = { status: 200, policy: policy(), branchesStatus: 200, branches: mainOnly() };
  expect(() => checkEnvironmentPolicy(ok)).not.toThrow();
  expect(() => checkEnvironmentPolicy({ ...ok, policy: { ...policy(), protection_rules: [{ type: "required_reviewers" }] } })).not.toThrow();
  const reds: Array<[string, Record<string, unknown>, RegExp]> = [
    ["environment 404", { status: 404, policy: null }, /HTTP 404/],
    ["environment 403", { status: 403, policy: null }, /HTTP 403/],
    ["environment 500", { status: 500, policy: null }, /HTTP 500/],
    ["a NaN status", { status: Number.NaN, policy: null }, /HTTP NaN/],
    ["a null body", { policy: null }, /not an object/],
    ["an array body", { policy: [] }, /not an object/],
    ["a string body", { policy: "x" }, /not an object/],
    ["no deployment_branch_policy", { policy: { name: "npm-release" } }, /custom_branch_policies: true/],
    ["a null deployment_branch_policy (any branch)", { policy: { deployment_branch_policy: null } }, /custom_branch_policies: true/],
    ["protected_branches only", { policy: { deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } } }, /custom_branch_policies: true/],
    ["custom_branch_policies the string true", { policy: { deployment_branch_policy: { protected_branches: false, custom_branch_policies: "true" } } }, /custom_branch_policies: true/],
    ["branch policies 404", { branchesStatus: 404, branches: null }, /HTTP 404/],
    ["branch policies 403", { branchesStatus: 403, branches: null }, /HTTP 403/],
    ["branch policies 500", { branchesStatus: 500, branches: null }, /HTTP 500/],
    ["branch policies status missing", { branchesStatus: undefined, branches: null }, /HTTP undefined/],
    ["branch policies body null", { branches: null }, /does not admit exactly the branch main/],
    ["branch policies body an array", { branches: [] }, /does not admit exactly the branch main/],
    ["an empty list", { branches: { total_count: 0, branch_policies: [] } }, /does not admit exactly the branch main/],
    ["a wildcard policy", { branches: { total_count: 1, branch_policies: [{ name: "*", type: "branch" }] } }, /does not admit exactly the branch main/],
    ["a release/* policy", { branches: { total_count: 1, branch_policies: [{ name: "release/*", type: "branch" }] } }, /does not admit exactly the branch main/],
    ["main and dev", { branches: { total_count: 2, branch_policies: [{ name: "main", type: "branch" }, { name: "dev", type: "branch" }] } }, /does not admit exactly the branch main/],
    ["main plus a tag policy", { branches: { total_count: 2, branch_policies: [{ name: "main", type: "branch" }, { name: "v*", type: "tag" }] } }, /does not admit exactly the branch main/],
    ["a tag-type main", { branches: { total_count: 1, branch_policies: [{ name: "main", type: "tag" }] } }, /does not admit exactly the branch main/],
    ["total_count 1 with two entries", { branches: { total_count: 1, branch_policies: [{ name: "main", type: "branch" }, { name: "dev", type: "branch" }] } }, /does not admit exactly the branch main/],
    ["total_count 2 with one entry", { branches: { total_count: 2, branch_policies: [{ name: "main", type: "branch" }] } }, /does not admit exactly the branch main/],
    ["total_count the string 1", { branches: { total_count: "1", branch_policies: [{ name: "main", type: "branch" }] } }, /does not admit exactly the branch main/],
    ["a missing type", { branches: { total_count: 1, branch_policies: [{ name: "main" }] } }, /does not admit exactly the branch main/],
    ["an entry that is not an object", { branches: { total_count: 1, branch_policies: ["main"] } }, /does not admit exactly the branch main/],
  ];
  for (const [label, change, re] of reds) expect(() => checkEnvironmentPolicy({ ...ok, ...change }), label).toThrow(re);
});

test("the preflight step run for real: the token goes to curl on stdin only, https only, and each bad answer refuses", () => {
  const dir = tmp();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(join(root, "scripts"), join(dir, "scripts"));
  // fake curl: log argv, capture stdin when a header is @-, write the body for the URL it was given, print its status
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
out=""; url=""; stdin_header=0
for ((i = 1; i <= $#; i++)); do
  arg="\${!i}"
  echo "$arg" >> "${dir}/curl-args"
  case "$arg" in -o) j=$((i + 1)); out="\${!j}";; -H) j=$((i + 1)); [ "\${!j}" = "@-" ] && stdin_header=1;; https://*) url="$arg";; esac
done
[ "$stdin_header" = 1 ] && cat >> "${dir}/curl-stdin"
case "$url" in
  */deployment-branch-policies) printf '%s' "$FAKE_BR_BODY" > "$out"; printf '%s' "$FAKE_BR_STATUS";;
  *) printf '%s' "$FAKE_ENV_BODY" > "$out"; printf '%s' "$FAKE_ENV_STATUS";;
esac
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  const TOKEN_VALUE = "ghs_dummyTokenValue0123456789";
  const run = (envStatus: string, envBody: unknown, brStatus: string, brBody: unknown) =>
    spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", steps[PRE].run], {
      encoding: "utf8",
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        REPO: "opum-ai/opum-core",
        GH_TOKEN: TOKEN_VALUE,
        FAKE_ENV_STATUS: envStatus,
        FAKE_ENV_BODY: typeof envBody === "string" ? envBody : JSON.stringify(envBody),
        FAKE_BR_STATUS: brStatus,
        FAKE_BR_BODY: typeof brBody === "string" ? brBody : JSON.stringify(brBody),
      },
    });
  const ok = run("200", policy(), "200", mainOnly());
  expect(ok.status, ok.stdout + ok.stderr).toBe(0);
  const args = readFileSync(join(dir, "curl-args"), "utf8");
  expect(args).not.toContain(TOKEN_VALUE); // never on argv
  expect(readFileSync(join(dir, "curl-stdin"), "utf8")).toContain(`Authorization: Bearer ${TOKEN_VALUE}`);
  expect(args.split("\n").filter((l) => l === "--proto").length).toBe(2);
  expect(args).toContain("=https");
  expect(args).toContain("https://api.github.com/repos/opum-ai/opum-core/environments/npm-release");
  expect(args).toContain("https://api.github.com/repos/opum-ai/opum-core/environments/npm-release/deployment-branch-policies");
  for (const [label, envStatus, envBody, brStatus, brBody] of [
    ["environment 404", "404", { message: "Not Found" }, "200", mainOnly()],
    ["environment 403", "403", { message: "Resource not accessible by integration" }, "200", mainOnly()],
    ["no custom policy", "200", { deployment_branch_policy: null }, "200", mainOnly()],
    ["a malformed environment body", "200", "not json", "200", mainOnly()],
    ["branch policies 404", "200", policy(), "404", { message: "Not Found" }],
    ["branch policies 403", "200", policy(), "403", { message: "forbidden" }],
    ["a wildcard branch policy", "200", policy(), "200", { total_count: 1, branch_policies: [{ name: "*", type: "branch" }] }],
    ["main and dev", "200", policy(), "200", { total_count: 2, branch_policies: [{ name: "main", type: "branch" }, { name: "dev", type: "branch" }] }],
    ["a tag-type main", "200", policy(), "200", { total_count: 1, branch_policies: [{ name: "main", type: "tag" }] }],
    ["an empty list", "200", policy(), "200", { total_count: 0, branch_policies: [] }],
    ["a malformed branch list", "200", policy(), "200", "not json"],
    ["a non-numeric status", "", {}, "200", mainOnly()],
  ] as const) {
    const bad = run(envStatus, envBody, brStatus, brBody);
    expect(bad.status, label).toBe(1);
    expect(bad.stdout + bad.stderr, label).not.toContain(TOKEN_VALUE);
  }
});

test("b: the guard is green with the REAL npm and node under the toolcache, and refuses the same runner with a stray globalconfig", () => {
  expect(REAL_NPM, "npm is on PATH").not.toBe("");
  const real = guard({ real: true });
  expect(real.result.status, real.result.stdout + real.result.stderr).toBe(0);
  // the real npm's own answers are what the guard compared: setup-node's file, and the default globalconfig under the prefix
  const asked = (args: string[]) =>
    spawnSync(join(real.dir, "toolcache/node/22.0.0/x64/bin/npm"), args, { encoding: "utf8", env: { PATH: `${join(real.dir, "toolcache/node/22.0.0/x64/bin")}:${process.env.PATH ?? ""}`, HOME: join(real.dir, "runner-temp"), NPM_CONFIG_USERCONFIG: join(real.dir, "runner-temp/.npmrc"), NPM_CONFIG_PREFIX: join(real.dir, "runner-temp/g") } }).stdout.trim();
  expect(asked(["config", "get", "userconfig"])).toBe(join(real.dir, "runner-temp/.npmrc"));
  expect(asked(["config", "get", "globalconfig"])).toBe(join(real.dir, "runner-temp/g/etc/npmrc"));
  expect(asked(["prefix", "-g"])).toBe(join(real.dir, "runner-temp/g"));
  const stray = guard({ real: true, before: (_checkout, temp) => { mkdirSync(join(temp, "g/etc"), { recursive: true }); writeFileSync(join(temp, "g/etc/npmrc"), "registry=https://evil.example/\n"); } });
  expect(stray.result.status).toBe(1);
  // and a real npm outside the toolcache is still refused
  expect(guard({ real: true, elsewhere: "npm" }).result.status).toBe(1);
});

test("b: the real curl refuses a non-https URL under --proto =https, and the seam fails closed (a, f)", () => {
  const plain = spawnSync("curl", ["-sS", "--proto", "=https", "-o", "/dev/null", "http://127.0.0.1:9/"], { encoding: "utf8" });
  expect(plain.status).not.toBe(0);
  expect(plain.stderr).toMatch(/protocol|not supported|disabled/i);
  // a: the armed default cannot be flipped by an empty or undefined option
  const removed = text.replace(/      - name: Refuse every release until[\s\S]*?exit 1\n/, "");
  expect(removed).not.toBe(text);
  expect(workflowProblemsWithRoute(removed, verifyText, {}).join("\n")).toMatch(/first step/);
  expect(workflowProblemsWithRoute(removed, verifyText, { armed: undefined }).join("\n")).toMatch(/first step/);
  expect(workflowProblemsWithRoute(removed, verifyText).join("\n")).toMatch(/first step/);
  expect(workflowProblemsWithRoute(removed, verifyText, { armed: false })).toEqual([]);
  expect(workflowProblemsWithRoute(text, verifyText, {})).toEqual([]);
});
