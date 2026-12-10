import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workflowProblems, yamlKeyProblems } from "./release-workflow-scan";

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
  const treeWith = (file?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "ocore20a-"));
    made.push(dir);
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", ".npmrc"), "ignored: inside .git\n");
    mkdirSync(join(dir, "pkg/deep"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    if (file) writeFileSync(join(dir, file), "registry=https://evil.example/\n");
    return spawnSync("bash", ["-eo", "pipefail", "-c", run], { cwd: dir, encoding: "utf8" });
  };
  const clean = treeWith();
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain("no .npmrc in the tree");
  for (const file of [".npmrc", "pkg/deep/.npmrc", ".NPMRC"]) {
    const red = treeWith(file);
    expect(red.status, file).toBe(1);
    expect(red.stdout, file).toContain("::error::a committed .npmrc is refused");
  }
});
