import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verifyWorkflowProblems } from "./release-verify-scan";

/**
 * OCORE-20b1: finalize in release-verify.yml. It needs verify, is the sole contents: write job, tags
 * ONLY at needs.verify.outputs.proven_sha and asserts the REMOTE tag peels to it. The scanner pins
 * every key, env value and run text (each mutated red below, the real file as the clean control);
 * and the real run text is executed against real git remotes, red and green in the same run.
 */

const root = join(__dirname, "..");
const text = readFileSync(join(root, ".github/workflows/release-verify.yml"), "utf8");
const doc = Bun.YAML.parse(text) as any;
const finalize = doc.jobs.finalize;
const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("positive control: the real workflow scans clean with exactly verify and finalize", () => {
  expect(verifyWorkflowProblems(text)).toEqual([]);
  expect(Object.keys(doc.jobs)).toEqual(["verify", "finalize"]);
  expect(finalize.steps.length).toBe(3);
  expect(finalize.permissions).toEqual({ contents: "write" });
  // contents: write appears nowhere else
  expect(JSON.stringify(doc.jobs.verify)).not.toContain("write");
});

const CHECKOUT = "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          ref: ${{ needs.verify.outputs.proven_sha }}\n";
const FIN = text.indexOf("\n  finalize:\n");
const inFinalize = (change: (job: string) => string) => text.slice(0, FIN) + change(text.slice(FIN));

test("each finalize rule goes red when its line is mutated", () => {
  const cases: Array<[string, (j: string) => string, RegExp]> = [
    ["needs removed", (j) => j.replace("    needs: verify\n", ""), /need exactly verify|non-read permission/],
    ["needs widened", (j) => j.replace("    needs: verify\n", "    needs: [verify]\n").replace("[verify]", "[verify, finalize]"), /need exactly verify/],
    ["a second permission", (j) => j.replace("      contents: write\n", "      contents: write\n      packages: write\n"), /non-read permission|permissions are not exactly/],
    ["id-token on finalize", (j) => j.replace("      contents: write\n", "      contents: write\n      id-token: write\n"), /id-token/],
    ["an environment on finalize", (j) => j.replace("    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest\n    environment: npm-release\n"), /environment|job keys|allowlist/],
    ["a tag ref from github.sha", (j) => j.replace("ref: ${{ needs.verify.outputs.proven_sha }}", "ref: ${{ github.sha }}"), /checkout `with`|github\.sha/],
    ["a tag ref from an input", (j) => j.replace("ref: ${{ needs.verify.outputs.proven_sha }}", "ref: ${{ inputs.version }}"), /checkout `with`|input/],
    ["a checkout that persists credentials", (j) => j.replace("persist-credentials: false", "persist-credentials: true"), /checkout `with`/],
    ["PROVEN from a step output", (j) => j.replace("          PROVEN: ${{ needs.verify.outputs.proven_sha }}\n        run: |\n          [[", "          PROVEN: ${{ steps.prove.outputs.proven_sha }}\n        run: |\n          [["), /HEAD check env|step output|appears in finalize/],
    ["PROVEN from an input in the tag step", (j) => j.replace("          VERSION: ${{ inputs.version }}\n          PROVEN: ${{ needs.verify.outputs.proven_sha }}", "          VERSION: ${{ inputs.version }}\n          PROVEN: ${{ inputs.version }}"), /tag step env|input/],
    ["a second input read", (j) => j.replace("          VERSION: ${{ inputs.version }}\n          PROVEN:", "          VERSION: ${{ inputs.run_id }}\n          PROVEN:"), /tag step env|input/],
    ["a secret in the tag step", (j) => j.replace("GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}"), /secret/],
    ["the peel softened to a substring", (j) => j.replace('test "$(git rev-parse "refs/tags/v$VERSION^{commit}")" = "$PROVEN" ||', 'git rev-parse "refs/tags/v$VERSION^{commit}" | grep -q "$PROVEN" ||'), /tag step is not byte for byte/],
    ["the peel removed", (j) => j.replace('test "$(git rev-parse "refs/tags/v$VERSION^{commit}")" = "$PROVEN" || { echo "::error::the remote tag v$VERSION does not peel to the proven SHA"; exit 1; }\n', ""), /tag step is not byte for byte/],
    ["a forced tag push", (j) => j.replace('push origin "refs/tags/', 'push --force origin "refs/tags/'), /tag step is not byte for byte/],
    ["the HEAD check weakened", (j) => j.replace('test "$(git rev-parse HEAD)" = "$PROVEN"', 'true'), /HEAD check is not byte for byte/],
    ["the grammar check dropped", (j) => j.replace("[[ $PROVEN =~ ^[0-9a-f]{40}$ ]] || { echo \"::error::the verified run's proven_sha is empty or not 40 hex characters\"; exit 1; }\n          test", "test"), /HEAD check is not byte for byte/],
    ["an extra step", (j) => j + "      - name: x\n        shell: bash\n        run: true\n", /expected exactly 3/],
    ["an if on the tag step", (j) => j.replace("      - name: Create the tag at the proven SHA and assert the remote tag peels to it\n", "      - name: Create the tag at the proven SHA and assert the remote tag peels to it\n        if: always()\n"), /an if:|status-function|keys/],
    ["env on the checkout", (j) => j.replace(CHECKOUT, CHECKOUT.replace("        with:", "        env:\n          GIT_CONFIG_COUNT: \"1\"\n        with:")), /finalize step 0 has keys/],
    ["a working-directory on the tag step", (j) => j.replace("      - name: Create the tag at the proven SHA and assert the remote tag peels to it\n        shell: bash\n", "      - name: Create the tag at the proven SHA and assert the remote tag peels to it\n        shell: bash\n        working-directory: /tmp\n"), /finalize step 2 has keys/],
    ["a repo script run in finalize", (j) => j.replace("          echo \"tag v$VERSION peels to the proven SHA\"\n", "          echo \"tag v$VERSION peels to the proven SHA\"\n          node scripts/verify-attestation.mjs\n"), /tag step is not byte for byte/],
  ];
  for (const [label, change, re] of cases) {
    const mutated = inFinalize(change);
    expect(mutated, `${label} did not change the file`).not.toBe(text);
    expect(verifyWorkflowProblems(mutated).join("\n"), label).toMatch(re);
  }
  // finalize missing altogether is red, and so is a verify-only name set against the real file.
  expect(verifyWorkflowProblems(text.slice(0, FIN) + "\n").join("\n")).toMatch(/job names are|no finalize/);
});

test("an extra env key on finalize's steps hits the exact-env rule alone; an if: hits the if rule; a duplicate key hits the key scan", () => {
  const HEAD_ENV = "        env:\n          PROVEN: ${{ needs.verify.outputs.proven_sha }}\n        run: |\n          [[";
  const TAG_ENV = "          PROVEN: ${{ needs.verify.outputs.proven_sha }}\n        run: |\n          [[ $VERSION";
  expect(text).toContain(HEAD_ENV);
  expect(text).toContain(TAG_ENV);
  for (const [name, key, value] of [["GIT_CONFIG_COUNT", "GIT_CONFIG_COUNT", '"1"'], ["LD_PRELOAD", "LD_PRELOAD", "./x.so"]] as const) {
    const step1 = inFinalize((j) => j.replace(HEAD_ENV, HEAD_ENV.replace("        run:", `          ${key}: ${value}\n        run:`)));
    const step2 = inFinalize((j) => j.replace(TAG_ENV, `          ${key}: ${value}\n` + TAG_ENV));
    expect(step1, name).not.toBe(text);
    expect(step2, name).not.toBe(text);
    // the key sets still equal [env, name, run, shell], so ONLY the env rule can fire
    expect(verifyWorkflowProblems(step1), `${name} step 1`).toEqual(["the finalize HEAD check env is not exactly PROVEN from needs.verify.outputs.proven_sha"]);
    expect(verifyWorkflowProblems(step2), `${name} step 2`).toEqual([expect.stringContaining("the finalize tag step env is not exactly github.token, inputs.version and PROVEN")]);
  }
  for (const [label, anchor] of [
    ["the checkout", "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0\n        with:\n          ref: ${{ needs.verify.outputs.proven_sha }}"],
    ["the HEAD check", "      - name: Check out the proven SHA, not a moved ref\n        shell: bash\n"],
    ["the tag step", "      - name: Create the tag at the proven SHA and assert the remote tag peels to it\n        shell: bash\n"],
  ] as const) {
    const mutated = inFinalize((j) => j.replace(anchor, anchor.replace(/\n( +(with|shell):)/, "\n        if: github.ref == 'refs/heads/main'\n$1")));
    expect(mutated, label).not.toBe(text);
    expect(verifyWorkflowProblems(mutated).join("\n"), label).toMatch(/finalize step \d has an if:/);
  }
  for (const [label, source] of [
    ["a second finalize job", text + "\n  finalize:\n    needs: verify\n"],
    ["a second permissions key in finalize", inFinalize((j) => j.replace("    permissions:\n      contents: write\n", "    permissions:\n      contents: write\n    permissions:\n      contents: read\n"))],
  ] as const) {
    expect(source, label).not.toBe(text);
    expect(verifyWorkflowProblems(source).join("\n"), label).toMatch(/duplicate key (finalize|permissions)/);
  }
});

test("the token reaches only the push, masked and scoped to that one command, never git -c", () => {
  const run: string = finalize.steps[2].run;
  expect(run).toContain('echo "::add-mask::$auth"');
  expect(run.indexOf("::add-mask::")).toBeLessThan(run.indexOf("git push"));
  expect(run).toMatch(/^GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http\.https:\/\/github\.com\/\.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic \$auth" git push origin "refs\/tags\/v\$VERSION"$/m);
  expect(run).not.toMatch(/git -c|export |http\.extraheader=/);
  expect(run).toContain('git rev-parse "refs/tags/v$VERSION^{commit}"');
  for (const [label, change] of [
    ["the mask dropped", (j: string) => j.replace('          echo "::add-mask::$auth"\n', "")],
    ["git -c instead of env", (j: string) => j.replace('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" git push', 'git -c "http.extraheader=AUTHORIZATION: basic $auth" push')],
    ["the short-name peel", (j: string) => j.replace('git rev-parse "refs/tags/v$VERSION^{commit}"', 'git rev-parse "v$VERSION^{commit}"')],
  ] as const) {
    const mutated = inFinalize(change);
    expect(mutated, label).not.toBe(text);
    expect(verifyWorkflowProblems(mutated).join("\n"), label).toMatch(/tag step is not byte for byte/);
  }
});

// --- run the real step text against real git remotes ---------------------------------------
const CHECK_RUN: string = finalize.steps[1].run;
const TAG_RUN: string = finalize.steps[2].run;
const VERSION = "1.0.0-rc.1";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function runStep(run: string, cwd: string, env: Record<string, string>) {
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", run], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GH_TOKEN: "dummy-token", ...env } });
}
/** A bare remote with two commits on main, and a checkout of it at the first. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ocore20b1-"));
  made.push(dir);
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "init", "-q", "-b", "main", seed);
  git(seed, "commit", "-q", "--allow-empty", "-m", "one");
  const c1 = git(seed, "rev-parse", "HEAD");
  git(seed, "commit", "-q", "--allow-empty", "-m", "two");
  const c2 = git(seed, "rev-parse", "HEAD");
  git(seed, "push", "-q", remote, "main");
  const work = join(dir, "work");
  git(dir, "clone", "-q", remote, work);
  git(work, "checkout", "-q", "--detach", c1);
  return { dir, remote, seed, work, c1, c2 };
}

test("the HEAD check step: green at the proven SHA, red for a moved ref, an empty value and a malformed one", () => {
  const f = fixture();
  const ok = runStep(CHECK_RUN, f.work, { PROVEN: f.c1 });
  expect(ok.status, ok.stderr).toBe(0);
  for (const [label, proven] of [["moved ref", f.c2], ["empty", ""], ["short", f.c1.slice(0, 39)], ["upper case", f.c1.toUpperCase()], ["newline", `${f.c1}\n`]] as const) {
    const bad = runStep(CHECK_RUN, f.work, { PROVEN: proven });
    expect(bad.status, label).not.toBe(0);
  }
});

test("the tag step creates the tag at the proven SHA and asserts the remote tag peels to it, proved both ways", () => {
  const f = fixture();
  const env = { PROVEN: f.c1, VERSION };
  // green, and again (idempotent): the remote tag is the proven commit.
  const first = runStep(TAG_RUN, f.work, env);
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain("peels to the proven SHA");
  expect(git(f.dir, "--git-dir", f.remote, "rev-parse", `v${VERSION}^{commit}`)).toBe(f.c1);
  // a rerun on a fresh runner (a fresh clone without tags, as actions/checkout makes, at the proven SHA) finds the tag already there at the same commit.
  const rerun = join(f.dir, "rerun");
  git(f.dir, "clone", "-q", "--no-tags", f.remote, rerun);
  git(rerun, "checkout", "-q", "--detach", f.c1);
  const again = runStep(TAG_RUN, rerun, env);
  expect(again.status, again.stderr).toBe(0);

  // red: the remote already holds the tag at ANOTHER commit; the push is rejected, nothing moves.
  const g = fixture();
  git(g.seed, "tag", `v${VERSION}`, g.c2);
  git(g.seed, "push", "-q", g.remote, `refs/tags/v${VERSION}`);
  const clash = runStep(TAG_RUN, g.work, { PROVEN: g.c1, VERSION });
  expect(clash.status, clash.stdout).not.toBe(0);
  expect(git(g.dir, "--git-dir", g.remote, "rev-parse", `v${VERSION}^{commit}`)).toBe(g.c2);

  // red: the peel assertion itself. The push lands in one repository but the read-back comes from
  // another whose tag is a different commit, so ONLY the peel can catch it.
  const h = fixture();
  const other = join(h.dir, "other.git");
  git(h.dir, "clone", "-q", "--bare", h.remote, other);
  git(other, "tag", `v${VERSION}`, h.c2);
  git(h.work, "config", "remote.origin.pushurl", h.remote);
  git(h.work, "config", "remote.origin.url", other);
  const peel = runStep(TAG_RUN, h.work, { PROVEN: h.c1, VERSION });
  expect(peel.status).not.toBe(0);
  expect(peel.stdout).toContain("does not peel to the proven SHA");

  // red: a malformed version is refused before any tag exists.
  const k = fixture();
  for (const version of ["1.0.0\nx", "2.0.0", "", "1.0.0-rc.0"]) {
    const bad = runStep(TAG_RUN, k.work, { PROVEN: k.c1, VERSION: version });
    expect(bad.status, JSON.stringify(version)).not.toBe(0);
  }
  expect(git(k.dir, "--git-dir", k.remote, "tag", "-l")).toBe("");
});
