// OCORE-17: the release package job's one edit to package.json. dev keeps
// `"private": true` (OCORE-11) so nothing can be published from it; the release
// workflow removes that key and sets the release version in ITS OWN CHECKOUT
// before `npm pack`, never in a commit. The version grammar is closed: a
// 1.0.0 stable or a 1.0.0-rc.N candidate, so a stray string cannot reach npm.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export const RELEASE_VERSION = /^1\.0\.0(-rc\.[1-9][0-9]*)?$/;

export function prepareReleaseManifest(manifest, version) {
  if (typeof version !== "string" || !RELEASE_VERSION.test(version))
    throw new Error(
      `${JSON.stringify(version)} is not 1.0.0 or 1.0.0-rc.N (N a positive integer, no leading zero)`,
    );
  const { private: _guard, ...rest } = manifest;
  return { ...rest, version };
}

// realpath on both sides: through a symlinked path the plain comparison is false and the
// script would exit 0 having decided nothing, which for a gate is a silent pass.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const path = join(root, "package.json");
  const next = prepareReleaseManifest(
    JSON.parse(readFileSync(path, "utf8")),
    process.argv[2],
  );
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  process.stdout.write(`release manifest prepared: version ${next.version}, no private key\n`);
}
