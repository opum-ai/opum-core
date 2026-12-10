// OCORE-32: every npm the repository's own tooling spawns is given a private
// cache under the OS temp directory and has the update notifier off, so no
// invocation writes the host's ~/.npm. opum-context watches that directory, and
// npm writes ~/.npm/_logs on every call. A fresh cache directory per call keeps
// two concurrent spawns from contending for one npm cache lock.
//
// The product's own spawns (src/cli.ts and src/installer/package-manager.ts) are
// deliberately out of scope: they run for the user and must honour the user's
// npm configuration.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Returns a copy of `base` (the caller's environment, process.env by default)
 * with `npm_config_cache` pointed at a fresh directory under the OS temp
 * directory and `npm_config_update_notifier` set to "false". Any inherited
 * casing variant of those two keys is dropped first, so an `NPM_CONFIG_CACHE`
 * in the parent environment cannot compete with the value set here.
 */
export function isolateNpmEnv(base = process.env) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    const lowered = key.toLowerCase();
    if (
      lowered === "npm_config_cache" ||
      lowered === "npm_config_update_notifier"
    )
      delete env[key];
  }
  env.npm_config_cache = mkdtempSync(join(tmpdir(), "opum-npm-cache-"));
  env.npm_config_update_notifier = "false";
  return env;
}
