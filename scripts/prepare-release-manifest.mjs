// OCORE-17: the release package job's one edit to package.json. dev keeps
// `"private": true` (OCORE-11) so nothing can be published from it; the release
// workflow removes that key and sets the release version in ITS OWN CHECKOUT
// before `npm pack`, never in a commit. The version grammar is closed
// (release-version.mjs) and must match the committed package.json, so a stray string
// cannot reach npm.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.mjs";
import { RELEASE_VERSION, committedVersionProblems } from "./release-version.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export { RELEASE_VERSION };

export function prepareReleaseManifest(manifest, version) {
  const problems = committedVersionProblems(version, manifest);
  if (problems.length) throw new Error(problems[0]);
  const { private: _guard, ...rest } = manifest;
  return { ...rest, version };
}

if (isMain(import.meta.url)) {
  const path = join(root, "package.json");
  const next = prepareReleaseManifest(
    JSON.parse(readFileSync(path, "utf8")),
    process.argv[2],
  );
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  process.stdout.write(`release manifest prepared: version ${next.version}, no private key\n`);
}
