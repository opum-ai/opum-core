// OCORE-12: every build starts from the current source only. `dist/` is
// gitignored and `tsc` does not clean its outDir, so JavaScript and declarations
// compiled on another branch survive a checkout; `npm pack` then publishes that
// stale output and the package-content check fails even though the source tree
// is clean. This removes the build directory before each build. On a fresh
// checkout (CI) there is nothing to remove, so the build output is unchanged.
import { readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.mjs";

const PACKAGE_NAME = "@opum-ai/core";

// The repository root comes from this module's own URL, never the cwd, so the
// build step removes the same directory however it was invoked.
const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** The manifest name at `base`, or null when it is missing or unreadable. */
function manifestName(base) {
  try {
    const manifest = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
    return typeof manifest.name === "string" ? manifest.name : null;
  } catch {
    return null;
  }
}

/** Remove a project's build output directory, if present. */
export function cleanBuildOutput(projectRoot = root) {
  // The target is always <root>/dist: an absolute root is required, so a cwd
  // can never choose what is removed. Before removing anything the root must
  // be this package's own directory, proved by its manifest name.
  if (!isAbsolute(projectRoot))
    throw new Error(
      `refusing the relative project root ${JSON.stringify(projectRoot)}; the build directory is resolved against the repository root, never the cwd`,
    );
  const base = resolve(projectRoot);
  if (manifestName(base) !== PACKAGE_NAME)
    throw new Error(
      `refusing to clean ${JSON.stringify(join(base, "dist"))}: ${JSON.stringify(join(base, "package.json"))} does not name ${PACKAGE_NAME}`,
    );
  rmSync(join(base, "dist"), { recursive: true, force: true });
}

if (isMain(import.meta.url)) cleanBuildOutput();
