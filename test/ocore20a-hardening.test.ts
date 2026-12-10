import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ciWorkflowProblems, workflowProblems, yamlKeyProblems } from "./release-workflow-scan";

/**
 * OCORE-20a: hardening of the armed release workflow. Step 0 stays; nothing here changes
 * behaviour. N1 (with: pins), N2 (env values and needs), N3 (every run text), the duplicate
 * and merge key refusal, and N4c (ci.yml refuses a committed .npmrc). Each rule goes red under a
 * mutation and the clean file is the positive control in the same run.
 */

const root = join(__dirname, "..");
const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const START = text.indexOf("\n  publish:\n");
const inPublish = (change: (job: string) => string) => text.slice(0, START) + change(text.slice(START));
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

test("positive control: the real workflow has no problem and the scanner read the publish job", () => {
  expect(workflowProblems(text)).toEqual([]);
  expect(START).toBeGreaterThan(0);
  expect(text).toContain("npm stage publish");
});

test("N1: every publish uses: step's with: is pinned by exact equality", () => {
  const cases: Array<[string, (j: string) => string, RegExp]> = [
    ["setup-node mirror", (j) => j.replace("          registry-url: https://registry.npmjs.org\n", "          registry-url: https://registry.npmjs.org\n          scope: '@opum-ai'\n"), /setup-node\) with:/],
    ["setup-node registry changed", (j) => j.replace("registry-url: https://registry.npmjs.org", "registry-url: https://registry.evil.example"), /setup-node\) with:/],
    ["setup-node always-auth style extra key", (j) => j.replace("          node-version: 22\n", "          node-version: 22\n          always-auth: true\n"), /setup-node\) with:/],
    ["download-artifact repository", (j) => j.replace("          path: dl\n", "          path: dl\n          repository: attacker/opum-core\n"), /download-artifact\) with:/],
    ["download-artifact run-id", (j) => j.replace("          path: dl\n", "          path: dl\n          run-id: 1\n"), /download-artifact\) with:/],
    ["download-artifact github-token", (j) => j.replace("          path: dl\n", "          path: dl\n          github-token: ${{ github.token }}\n"), /download-artifact\) with:/],
    ["download-artifact artifact name", (j) => j.replace("name: opum-core-release-tarball", "name: other"), /download-artifact\) with:/],
    ["checkout ref to a moved ref", (j) => j.replace("          ref: ${{ needs.gate.outputs.proven_sha }}\n", "          ref: main\n"), /checkout\) with:/],
    ["checkout persists credentials", (j) => j.replace("persist-credentials: false", "persist-credentials: true"), /checkout\) with:/],
  ];
  for (const [label, change, re] of cases) {
    const problems = workflowProblems(inPublish(change)).join("\n");
    expect(problems, label).toMatch(re);
  }
});

test("N2: the four publish env values and needs are pinned exactly", () => {
  const cases: Array<[string, (j: string) => string, RegExp]> = [
    ["VERSION from another expression", (j) => j.replace("VERSION: ${{ inputs.version }}", "VERSION: ${{ inputs.tag }}"), /env values/],
    ["TAG hard-coded", (j) => j.replace("TAG: ${{ inputs.tag }}", "TAG: latest"), /env values/],
    ["PROVEN from the package job", (j) => j.replace("PROVEN: ${{ needs.gate.outputs.proven_sha }}", "PROVEN: ${{ github.sha }}"), /env values/],
    ["SHA512 from the gate", (j) => j.replace("SHA512: ${{ needs.package.outputs.tarball_sha512 }}", "SHA512: ${{ needs.gate.outputs.tarball_sha512 }}"), /env values/],
    ["needs gains a job", (j) => j.replace("needs: [gate, package]", "needs: [gate, package, next-step]"), /exactly gate and package/],
    ["needs loses a job", (j) => j.replace("needs: [gate, package]", "needs: [gate]"), /exactly gate and package/],
    ["needs duplicates a job", (j) => j.replace("needs: [gate, package]", "needs: [gate, gate, package]"), /exactly gate and package/],
  ];
  for (const [label, change, re] of cases) expect(workflowProblems(inPublish(change)).join("\n"), label).toMatch(re);
});

test("N3: every publish step's run text is byte-pinned, so a substring refusal cannot be dodged", () => {
  const cases: Array<[string, (j: string) => string, RegExp]> = [
    ["the HEAD check weakened", (j) => j.replace('run: test "$(git rev-parse HEAD)" = "$PROVEN"', 'run: test "$(git rev-parse HEAD)" != ""'), /run text/],
    ["the npm pin changed", (j) => j.replace("npm@12.2.3", "npm@12.2.4"), /run text/],
    ["a userconfig built in pieces", (j) => j.replace("run: node scripts/assert-npm-stage.mjs", 'run: |\n          f=".np""mrc"; printf "registry=https://x.example/\\n" > "./$f"\n          node scripts/assert-npm-stage.mjs'), /run text/],
    ["a ./.npmrc written in the plan step", (j) => j.replace("          status=", '          echo "registry=https://x.example/" > ./.npmrc\n          status='), /run text/],
    ["the sha512 comparison softened", (j) => j.replace('[[ "$got" == "$SHA512" ]]', "true"), /run text/],
    ["the input re-check softened", (j) => j.replace("^1\\.0\\.0(-rc\\.[1-9][0-9]*)?$", "^1\\..*$"), /run text/],
    ["the token step softened", (j) => j.replace('echo "the stage-only token is present', 'echo "token is present'), /byte for byte|run text/],
    ["the stage step softened", (j) => j.replace("--ignore-scripts --tag", "--tag"), /byte for byte|run text|flags/],
    ["an extra live step", (j) => j.replace("      - name: Plan against", "      - name: extra\n        shell: bash\n        run: true\n      - name: Plan against"), /live steps/],
    ["a step with an extra key", (j) => j.replace("      - name: Assert `npm stage` is present, by presence and not by version (G2)\n        shell: bash\n", "      - name: Assert `npm stage` is present, by presence and not by version (G2)\n        shell: bash\n        working-directory: /tmp\n"), /keys/],
    ["env on a plain step", (j) => j.replace("      - name: Plan against the registry (refuse an absent prior latest, a wrong tag, a live version)\n        shell: bash\n", "      - name: Plan against the registry (refuse an absent prior latest, a wrong tag, a live version)\n        shell: bash\n        env:\n          X: y\n"), /keys|env keys/],
  ];
  for (const [label, change, re] of cases) {
    const mutated = inPublish(change);
    expect(mutated, `${label} did not change the file`).not.toBe(text);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(re);
  }
});

test("the scanner refuses a duplicate key and a << merge key; a clean file and a block scalar are accepted", () => {
  expect(yamlKeyProblems(text)).toEqual([]);
  expect(yamlKeyProblems(readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8"))).toEqual([]);
  expect(yamlKeyProblems(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"))).toEqual([]);
  // A repeated key inside a block scalar is text, not a key.
  expect(yamlKeyProblems("a:\n  run: |\n    x: 1\n    x: 2\n  b: 1\n")).toEqual([]);
  const cases: Array<[string, string, RegExp]> = [
    ["a second publish: job", text + "\n  publish:\n    runs-on: ubuntu-latest\n    steps: []\n", /duplicate key publish/],
    ["a second steps: key in publish", text.replace("    steps:\n      - name: Refuse", "    steps: []\n    steps:\n      - name: Refuse"), /duplicate key steps/],
    ["a second env: key in publish", text.replace("    env:\n      VERSION:", "    env:\n      VERSION: x\n    env:\n      VERSION:"), /duplicate key env/],
    ["a duplicate key inside a step", text.replace("        run: npm install -g npm@12.2.3 --ignore-scripts\n", "        run: npm install -g npm@12.2.3 --ignore-scripts\n        run: true\n"), /duplicate key run/],
    ["a << merge key", text.replace("    env:\n      VERSION:", "    <<: {x: y}\n    env:\n      VERSION:"), /merge key/],
    ["an anchor", text.replace("    needs: [gate, package]\n    runs-on: ubuntu-latest\n    timeout-minutes: 20", "    needs: [gate, package]\n    runs-on: &r ubuntu-latest\n    timeout-minutes: 20"), /anchor or alias/],
    ["an alias of an anchor", text.replace("    runs-on: ubuntu-latest\n    timeout-minutes: 20", "    runs-on: &r ubuntu-latest\n    timeout-minutes: 20").replace("  next-step:\n    name:", "  next-step:\n    x: *r\n    name:"), /anchor or alias/],
  ];
  for (const [label, source, re] of cases) {
    expect(source, `${label} did not change the file`).not.toBe(text);
    expect(yamlKeyProblems(source).join("\n"), label).toMatch(re);
    // and the workflow scan itself reports it
    expect(workflowProblems(source).join("\n"), `${label} (workflowProblems)`).toMatch(re);
  }
});

test("N4c: ci.yml carries a step that refuses a committed .npmrc, run red and green in a real tree", () => {
  const ci = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as any;
  const steps: any[] = ci.jobs["source-gates"].steps;
  const at = steps.findIndex((s) => /\.npmrc/.test(s.name ?? ""));
  expect(at).toBeGreaterThan(-1);
  // directly after the checkout and before any install
  expect(String(steps[at - 1].uses)).toMatch(/actions\/checkout/);
  expect(steps.findIndex((s) => /bun install/.test(s.run ?? ""))).toBeGreaterThan(at);
  const run: string = steps[at].run;
  const treeWith = (file?: string, kind?: "symlink" | "dir") => {
    const dir = mkdtempSync(join(tmpdir(), "ocore20a-"));
    made.push(dir);
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", ".npmrc"), "ignored: inside .git\n");
    mkdirSync(join(dir, "pkg/deep"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    if (file) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), "registry=https://evil.example/\n");
    }
    if (kind === "symlink") symlinkSync("/nonexistent-target", join(dir, "pkg/.npmrc"));
    if (kind === "dir") mkdirSync(join(dir, "pkg/.npmrc"));
    return spawnSync("bash", ["-eo", "pipefail", "-c", run], { cwd: dir, encoding: "utf8" });
  };
  const clean = treeWith();
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain("no .npmrc in the tree");
  for (const file of [".npmrc", "pkg/deep/.npmrc", ".NPMRC", ".hidden/sub/.npmrc"]) {
    const red = treeWith(file);
    expect(red.status, file).toBe(1);
    expect(red.stdout, file).toContain("::error::a committed .npmrc is refused");
  }
  for (const kind of ["symlink", "dir"] as const) {
    const red = treeWith(undefined, kind);
    expect(red.status, kind).toBe(1);
    expect(red.stdout, kind).toContain("::error::a committed .npmrc is refused");
  }
});

test("N4c cannot be disabled: ci.yml is scanned structurally, the real file is the clean control", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  expect(ciWorkflowProblems(ci)).toEqual([]);
  const STEP = "      - name: refuse a committed .npmrc anywhere in the tree\n        shell: bash\n";
  const JOB = "    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    steps:\n";
  expect(ci).toContain(STEP);
  expect(ci).toContain(JOB);
  const cases: Array<[string, string, RegExp]> = [
    ["continue-on-error on the step", ci.replace(STEP, STEP + "        continue-on-error: true\n"), /keys name, shell, run/],
    ["if: false on the step", ci.replace(STEP, STEP + "        if: false\n"), /keys name, shell, run/],
    ["a working-directory on the step", ci.replace(STEP, STEP + "        working-directory: .github\n"), /keys name, shell, run/],
    ["a custom shell", ci.replace(STEP, STEP.replace("shell: bash", "shell: python {0}")), /shell is not bash/],
    ["BASH_ENV on the step", ci.replace(STEP, STEP + "        env:\n          BASH_ENV: ./x.sh\n"), /keys name, shell, run/],
    ["the step's run softened", ci.replace("            exit 1\n          fi\n          echo \"no .npmrc", "            exit 0\n          fi\n          echo \"no .npmrc"), /run text/],
    ["the step moved after the install", ci.replace(/      # N4c[\s\S]*?echo "no \.npmrc in the tree"\n/, "").replace("      - name: typecheck", STEP + '        run: echo "no .npmrc in the tree"\n      - name: typecheck'), /directly after the checkout/],
    ["continue-on-error on the job", ci.replace(JOB, "    continue-on-error: true\n" + JOB), /source-gates has continue-on-error/],
    ["if on the job", ci.replace(JOB, "    if: false\n" + JOB), /source-gates has if/],
    ["env on the job", ci.replace(JOB, "    env:\n      BASH_ENV: ./x.sh\n" + JOB), /source-gates has env/],
    ["defaults on the job", ci.replace(JOB, "    defaults:\n      run:\n        shell: sh\n" + JOB), /source-gates has defaults/],
    ["a workflow-level env", ci.replace("\njobs:\n", "\nenv:\n  BASH_ENV: ./x.sh\n\njobs:\n"), /workflow-level env/],
    ["workflow-level defaults", ci.replace("\njobs:\n", "\ndefaults:\n  run:\n    shell: sh\n\njobs:\n"), /workflow-level defaults/],
    ["a self-hosted runner", ci.replace(JOB, JOB.replace("ubuntu-latest", "self-hosted")), /ubuntu-latest/],
  ];
  for (const [label, source, re] of cases) {
    expect(source, `${label} did not change the file`).not.toBe(ci);
    expect(ciWorkflowProblems(source).join("\n"), label).toMatch(re);
  }
});

test("a non-secret env on a publish uses step hits the key-set rule and the allowlist rule", () => {
  const cases: Array<[string, (j: string) => string]> = [
    ["GIT_CONFIG_COUNT on the checkout", (j) => j.replace("      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:", "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        env:\n          GIT_CONFIG_COUNT: \"1\"\n        with:")],
    ["LD_PRELOAD on setup-node", (j) => j.replace("          registry-url: https://registry.npmjs.org\n", "          registry-url: https://registry.npmjs.org\n        env:\n          LD_PRELOAD: ./x.so\n")],
  ];
  for (const [label, change] of cases) {
    const mutated = inPublish(change);
    expect(mutated, label).not.toBe(text);
    const problems = workflowProblems(mutated).join("\n");
    expect(problems, `${label}: key-set rule`).toMatch(/publish step \d+ keys/);
    expect(problems, `${label}: allowlist rule`).toMatch(/outside the exact allowlist/);
  }
});

test("yamlKeyProblems unquotes and trims keys, so a quoted or space-padded duplicate is caught", () => {
  for (const dup of ['"publish":', "'publish':", "publish :"]) {
    const source = text + `\n  ${dup}\n    runs-on: ubuntu-latest\n    steps: []\n`;
    expect(yamlKeyProblems(source).join("\n"), dup).toMatch(/duplicate key publish/);
  }
  expect(yamlKeyProblems(text + '\n  "<<": {x: y}\n').join("\n")).toMatch(/merge key/);
});

test("step 0's keys and the publish permissions are pinned exactly", () => {
  const cases: Array<[string, (j: string) => string, RegExp]> = [
    ["an id on the refusal", (j) => j.replace("      - name: Refuse every release until G3 and the finalize peel are on the route\n        shell: bash\n", "      - name: Refuse every release until G3 and the finalize peel are on the route\n        id: x\n        shell: bash\n"), /first step/],
    ["a working-directory on the refusal", (j) => j.replace("      - name: Refuse every release until G3 and the finalize peel are on the route\n        shell: bash\n", "      - name: Refuse every release until G3 and the finalize peel are on the route\n        shell: bash\n        working-directory: /tmp\n"), /first step/],
    ["a second permission on the publish job", (j) => j.replace("      actions: read\n", "      actions: read\n      packages: read\n"), /permissions are not exactly/],
    ["actions widened to write", (j) => j.replace("      actions: read\n", "      actions: write\n"), /permissions are not exactly|permission actions/],
    ["actions dropped", (j) => j.replace("      # The preflight reads the npm-release environment's policy.\n      actions: read\n", ""), /permissions are not exactly/],
    ["publish contents widened to write", (j) => j.replace("      contents: read\n      id-token: write", "      contents: write\n      id-token: write"), /permissions are not exactly|permission contents/],
  ];
  for (const [label, change, re] of cases) {
    const mutated = inPublish(change);
    expect(mutated, label).not.toBe(text);
    expect(workflowProblems(mutated).join("\n"), label).toMatch(re);
  }
});
