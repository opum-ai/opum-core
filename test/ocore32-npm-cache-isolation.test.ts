import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";

import { isolateNpmEnv } from "../scripts/npm-env.mjs";

/**
 * OCORE-32: the repository's own npm spawns must never write the host's ~/.npm.
 * isolateNpmEnv() redirects npm's cache to a fresh directory under the OS temp
 * directory and disables the update notifier. The sentinel is the positive
 * control: the helper must copy an unrelated variable through untouched, so an
 * env that dropped everything would fail this test rather than pass it.
 */

const SENTINEL_KEY = "OPUM_OCORE32_SENTINEL";
const SENTINEL_VALUE = "kept";

function isUnderTempDirectory(path: string): boolean {
  return resolve(path).startsWith(resolve(tmpdir()) + sep);
}

test("the env a spawned child receives isolates npm's cache and keeps unrelated variables", () => {
  const created: string[] = [];
  try {
    const child = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      { encoding: "utf8", env: isolateNpmEnv({ [SENTINEL_KEY]: SENTINEL_VALUE }) },
    );
    expect(child.status, child.stderr).toBe(0);
    const received = JSON.parse(child.stdout) as Record<string, string>;
    const cache = received.npm_config_cache ?? "";
    created.push(cache);

    expect(cache).not.toBe("");
    expect(isUnderTempDirectory(cache)).toBe(true);
    expect(statSync(cache).isDirectory()).toBe(true);
    expect(received.npm_config_update_notifier).toBe("false");
    // positive control: an unrelated variable survives the helper
    expect(received[SENTINEL_KEY]).toBe(SENTINEL_VALUE);
  } finally {
    for (const dir of created) if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

test("each call gets its own cache directory, so concurrent spawns never share a lock", () => {
  const created: string[] = [];
  try {
    const first = isolateNpmEnv({ [SENTINEL_KEY]: SENTINEL_VALUE });
    const second = isolateNpmEnv({ [SENTINEL_KEY]: SENTINEL_VALUE });
    created.push(first.npm_config_cache ?? "", second.npm_config_cache ?? "");

    expect(first.npm_config_cache).not.toBe(second.npm_config_cache);
    expect(first.npm_config_update_notifier).toBe("false");
    expect(second.npm_config_update_notifier).toBe("false");
    // positive control on both calls
    expect(first[SENTINEL_KEY]).toBe(SENTINEL_VALUE);
    expect(second[SENTINEL_KEY]).toBe(SENTINEL_VALUE);
  } finally {
    for (const dir of created) if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
