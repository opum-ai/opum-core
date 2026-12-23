import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * OCORE-74 (part 2): the node-smoke matrix alone runs the real manager
 * detection proof on every OS. It pins the pack step and both proof runs — the
 * runner's own npm and npm 12.2.3 installed into a temporary directory — so a
 * later edit cannot silently drop one.
 */

const root = join(__dirname, "..");
const ciText = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const ci = Bun.YAML.parse(ciText) as {
  jobs: Record<
    string,
    {
      name?: string;
      "runs-on"?: string;
      "timeout-minutes"?: number;
      strategy?: { matrix?: { os?: string[] } };
      steps?: Array<Record<string, unknown>>;
    }
  >;
};

const job = ci.jobs["node-smoke"];
const steps = job?.steps ?? [];
const runs = steps.map((step) => String(step.run ?? ""));

test("node smoke keeps its name, timeout and three-OS matrix", () => {
  expect(job, "a node-smoke job").toBeDefined();
  expect(job?.name).toBe("node smoke (${{ matrix.os }})");
  expect(job?.["runs-on"]).toBe("${{ matrix.os }}");
  expect(job?.strategy?.matrix?.os).toEqual([
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
  ]);
  expect(job?.["timeout-minutes"]).toBe(15);
});

test("after the build, node smoke packs the tarball and runs the proof with both npm versions", () => {
  const buildAt = runs.findIndex((run) => run.includes("bun run build"));
  expect(buildAt).toBeGreaterThanOrEqual(0);
  const packAt = runs.findIndex((run) => /\bnpm pack\b/.test(run));
  expect(packAt).toBeGreaterThan(buildAt);
  expect(runs[packAt]).toContain("$RUNNER_TEMP/manager-detection");
  expect(runs[packAt]).toContain("--ignore-scripts");

  const proof = runs
    .map((run, index) => ({ run, index }))
    .filter(({ run }) => run.includes("scripts/prove-manager-detection.mjs"));
  expect(proof).toHaveLength(2);
  expect(proof[0]?.index).toBeGreaterThan(packAt);
  expect(proof[1]?.index).toBeGreaterThan(packAt);

  const runnerNpm = proof[0]?.run ?? "";
  const npm12 = proof[1]?.run ?? "";
  for (const run of [runnerNpm, npm12]) {
    expect(run).toContain('--core "$RUNNER_TEMP/manager-detection/opum-ai-core-$version.tgz"');
    expect(run).toContain("--npm");
  }
  expect(runnerNpm).not.toContain("npm@12.2.3");
  expect(runnerNpm).toContain('--npm "$(command -v npm)"');
  expect(npm12).toContain("npm@12.2.3");
  expect(npm12).toContain("--ignore-scripts");
  // The real files npm writes: a global prefix, and its own npm command.
  expect(npm12).toContain('npm install -g --prefix "$tool"');
  expect(npm12).toContain('npm12="$tool/npm"');
  expect(npm12).toContain('npm12="$tool/bin/npm"');
  for (const run of [runnerNpm, npm12]) {
    expect(run).toContain("grep -E '^MANAGER DETECTION: ALL [1-9][0-9]* PASS'");
  }
});

test("the checkout's list refusal is checked by its reason, not only its exit code", () => {
  const run = runs.find((text) => text.includes("node bin/opum.cjs list")) ?? "";
  expect(run).toContain('"$code" -ne 6');
  expect(run).toContain("the global folder of the npm on PATH is");
});

test("the proof script exists and every node-smoke action is SHA-pinned", () => {
  expect(existsSync(join(root, "scripts/prove-manager-detection.mjs"))).toBe(true);
  for (const step of steps) {
    if (step.uses === undefined) continue;
    expect(String(step.uses), String(step.uses)).toMatch(/@[0-9a-f]{40}$/);
  }
});
