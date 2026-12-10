import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * OCORE-34 (F1/F2 of the Opus review of opum-ai/opum-core#43): the CLI path,
 * the main guard, the project-root derivation and the build wiring are
 * exercised end to end, not only through the exported function. A copied
 * project tree and a decoy cwd prove the script removes its own `<root>/dist`
 * and never the cwd's.
 */

const root = join(__dirname, "..");
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocore34-"));
  made.push(dir);
  return dir;
}

// OCORE-35: `package.json` runs the build with `node`, so prove the CLI path
// under node from PATH rather than only under process.execPath, which is Bun
// under `bun test`. Bun runs the same case as well when this is Bun.
const runtimes: Array<[string, string]> = [["node", "node"]];
if ((process.versions as { bun?: string }).bun)
  runtimes.push(["bun", process.execPath]);

for (const [label, runtime] of runtimes) {
  test(`the script removes its own project's dist, not the cwd's (under ${label})`, () => {
    const tmp = tempRoot();
    const proj = join(tmp, "proj");
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(join(proj, "scripts"), { recursive: true });
    mkdirSync(join(proj, "dist", "stale"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(elsewhere, "dist"), { recursive: true });
    copyFileSync(
      join(root, "scripts", "clean-dist.mjs"),
      join(proj, "scripts", "clean-dist.mjs"),
    );
    copyFileSync(
      join(root, "scripts", "is-main.mjs"),
      join(proj, "scripts", "is-main.mjs"),
    );
    writeFileSync(
      join(proj, "package.json"),
      JSON.stringify({ name: "@opum-ai/core" }),
    );
    writeFileSync(
      join(proj, "dist", "stale", "from-another-branch.js"),
      "module.exports = 1;\n",
    );
    writeFileSync(join(proj, "src", "index.ts"), "export {};\n");
    writeFileSync(join(elsewhere, "dist", "keep.js"), "module.exports = 2;\n");

    const result = spawnSync(
      runtime,
      [join(proj, "scripts", "clean-dist.mjs")],
      { cwd: elsewhere, encoding: "utf8" },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(proj, "dist"))).toBe(false);
    // positive controls: the source tree and the decoy cwd are untouched
    expect(existsSync(join(proj, "src", "index.ts"))).toBe(true);
    expect(existsSync(join(elsewhere, "dist", "keep.js"))).toBe(true);
  });
}

test("the build script runs the cleaner before tsc", () => {
  const manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  expect(
    manifest.scripts.build?.startsWith("node scripts/clean-dist.mjs && "),
  ).toBe(true);
});
