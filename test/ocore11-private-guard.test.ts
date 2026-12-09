import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { assertManifest } from "../scripts/check-package.mjs";

/**
 * OCORE-11: the dev publish guard. `@opum-ai/core` declares version 1.0.0 but
 * is not released, so the committed manifest must carry `private: true`, and
 * `scripts/check-package.mjs` must refuse a manifest that does not. Each
 * refusal below is proved beside the committed manifest's acceptance in the
 * same run, so a green run means the gate accepts the real bytes AND rejects
 * the bad ones (not merely that it ran).
 */

const root = join(__dirname, "..");

type Manifest = Record<string, unknown> & { private?: unknown };

function committedManifest(): Manifest {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest;
}

test("the committed dev manifest is private and passes the content check", () => {
  const manifest = committedManifest();
  // The guard is on the bytes that would be published, not a copy of them.
  expect(manifest.private).toBe(true);
  // Positive control: the rest of the release-field check still accepts it.
  expect(() => assertManifest(manifest)).not.toThrow();
});

test("the content check refuses a manifest with no private guard, while accepting the committed one in the same run", () => {
  const manifest = committedManifest();
  expect(() => assertManifest(manifest)).not.toThrow();

  const { private: _omitted, ...withoutPrivate } = manifest;
  expect(withoutPrivate).not.toHaveProperty("private");
  expect(() => assertManifest(withoutPrivate)).toThrow(/private/);
});

test("the content check refuses private: false", () => {
  expect(() => assertManifest(committedManifest())).not.toThrow();
  expect(() => assertManifest({ ...committedManifest(), private: false })).toThrow(
    /private/,
  );
});

test("the guard error names OCORE-7 so the release step knows what to remove", () => {
  const { private: _omitted, ...withoutPrivate } = committedManifest();
  expect(() => assertManifest(withoutPrivate)).toThrow(/OCORE-7/);
});
