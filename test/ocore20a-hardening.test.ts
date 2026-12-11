import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ciWorkflowProblems, workflowProblems, yamlKeyProblems } from "./release-workflow-scan";

/**
 * OCORE-20a: hardening of the release workflow. (OCORE-24 PR 2 has since removed step 0 and flipped
 * ARMED false; nothing in this file depended on the armed state.) N1 (with: pins), N2 (env values and
 * needs), N3 (every run text), the duplicate and merge key refusal, and N4c (ci.yml refuses a committed
 * .npmrc). Each rule goes red under a mutation and the clean file is the positive control in the same run.
 */

const root = join(__dirname, "..");
const text = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

test("the scanner refuses a duplicate key and a << merge key; a clean file and a block scalar are accepted", () => {
  expect(yamlKeyProblems(text)).toEqual([]);
  expect(yamlKeyProblems(readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8"))).toEqual([]);
  expect(yamlKeyProblems(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"))).toEqual([]);
  // A repeated key inside a block scalar is text, not a key.
  expect(yamlKeyProblems("a:\n  run: |\n    x: 1\n    x: 2\n  b: 1\n")).toEqual([]);
  const cases: Array<[string, string, RegExp]> = [
    ["a second publish: job", text + "\n  publish:\n    runs-on: ubuntu-latest\n    steps: []\n", /duplicate key publish/],
    ["a second steps: key in publish", text.replace("    steps:\n      - name: Re-check the values this job received (presence and grammar)", "    steps: []\n    steps:\n      - name: Re-check the values this job received (presence and grammar)"), /duplicate key steps/],
    ["a second env: key in publish", text.replace("    env:\n      VERSION:", "    env:\n      VERSION: x\n    env:\n      VERSION:"), /duplicate key env/],
    ["a duplicate key inside a step", text.replace("        run: |\n          test \"$(git rev-parse HEAD)\" = \"$PROVEN\"\n", "        run: |\n          test \"$(git rev-parse HEAD)\" = \"$PROVEN\"\n        run: true\n"), /duplicate key run/],
    ["a << merge key", text.replace("    env:\n      VERSION:", "    <<: {x: y}\n    env:\n      VERSION:"), /merge key/],
    ["an anchor", text.replace("    needs: [gate, package, plan]\n    if: needs.gate.outputs.mode == 'release'\n    runs-on: ubuntu-latest\n    timeout-minutes: 20", "    needs: [gate, package, plan]\n    if: needs.gate.outputs.mode == 'release'\n    runs-on: &r ubuntu-latest\n    timeout-minutes: 20"), /anchor or alias/],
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
    if (kind === "symlink") symlinkSync(join(dir, "pkg", "absent-target"), join(dir, "pkg/.npmrc"));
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

test("yamlKeyProblems unquotes and trims keys, so a quoted or space-padded duplicate is caught", () => {
  for (const dup of ['"publish":', "'publish':", "publish :"]) {
    const source = text + `\n  ${dup}\n    runs-on: ubuntu-latest\n    steps: []\n`;
    expect(yamlKeyProblems(source).join("\n"), dup).toMatch(/duplicate key publish/);
  }
  expect(yamlKeyProblems(text + '\n  "<<": {x: y}\n').join("\n")).toMatch(/merge key/);
});
