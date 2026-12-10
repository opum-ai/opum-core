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
const steps: any[] = doc.jobs.plan.steps;
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore20b2a-"));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const idx = (prefix: string) => steps.findIndex((s) => String(s.name ?? "").startsWith(prefix));
const PRE = idx("Preflight");
const REG = "--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/";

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
