import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanBuildOutput } from "../scripts/clean-dist.mjs";

/**
 * OCORE-12: a build starts by removing dist/. `dist/` is gitignored and tsc
 * does not clean outDir, so output compiled on another branch otherwise
 * survives a checkout and reaches `npm pack`. The positive control is a sibling
 * `src/` file, which the cleaner must not touch.
 */

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocore12-"));
  made.push(dir);
  // The cleaner removes only this package's own build output (OCORE-34 F2).
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@opum-ai/core" }));
  return dir;
}

test("stale dist output from another branch is removed and a sibling survives", () => {
  const dir = project();
  mkdirSync(join(dir, "dist", "contract"), { recursive: true });
  writeFileSync(
    join(dir, "dist", "contract", "stale-from-another-branch.js"),
    'module.exports = "stale";\n',
  );
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "index.ts"), "export {};\n");

  cleanBuildOutput(dir);

  expect(existsSync(join(dir, "dist"))).toBe(false);
  // positive control: the cleaner removes the build output only
  expect(existsSync(join(dir, "src", "index.ts"))).toBe(true);
});

test("a fresh checkout with no dist is a clean no-op", () => {
  const dir = project();
  expect(() => cleanBuildOutput(dir)).not.toThrow();
  expect(existsSync(join(dir, "dist"))).toBe(false);
});

test("a relative project root is refused, so the cwd never chooses what is removed", () => {
  expect(() => cleanBuildOutput("relative-root")).toThrow(
    "refusing the relative project root",
  );
});

test("a root with no package.json is refused and its dist survives", () => {
  const dir = project();
  rmSync(join(dir, "package.json"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "keep.js"), "module.exports = 1;\n");

  expect(() => cleanBuildOutput(dir)).toThrow("@opum-ai/core");
  expect(existsSync(join(dir, "dist", "keep.js"))).toBe(true);
});

test("a root whose package.json names another package is refused", () => {
  const dir = project();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "left-pad" }));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "keep.js"), "module.exports = 1;\n");

  expect(() => cleanBuildOutput(dir)).toThrow("@opum-ai/core");
  expect(existsSync(join(dir, "dist", "keep.js"))).toBe(true);
});

// OCORE-35: an unreadable manifest is refused, never silently treated as clean.
const unusableManifests: ReadonlyArray<readonly [string, string]> = [
  ["invalid JSON", "{"],
  ["the literal null", "null"],
  ["a non-string name", JSON.stringify({ name: 1 })],
];

for (const [label, contents] of unusableManifests) {
  test(`a package.json holding ${label} is refused and its dist survives`, () => {
    const dir = project();
    writeFileSync(join(dir, "package.json"), contents);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "keep.js"), "module.exports = 1;\n");

    expect(() => cleanBuildOutput(dir)).toThrow("@opum-ai/core");
    expect(existsSync(join(dir, "dist", "keep.js"))).toBe(true);
  });
}

test("a package.json that is a directory is refused and its dist survives", () => {
  const dir = project();
  rmSync(join(dir, "package.json"));
  mkdirSync(join(dir, "package.json"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "keep.js"), "module.exports = 1;\n");

  expect(() => cleanBuildOutput(dir)).toThrow("@opum-ai/core");
  expect(existsSync(join(dir, "dist", "keep.js"))).toBe(true);
});
