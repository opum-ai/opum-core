// OCORE-17, DEC-331 G2: the npm in use must carry `npm stage`. The proof is
// PRESENCE, never a version comparison: `npm stage publish --help` exits 0 where
// the command exists and non-zero where it does not, so a version string that
// can name two different byte-sets is never trusted. Run it before anything
// touches the registry.
import { spawnSync } from "node:child_process";
import { isMain } from "./is-main.mjs";
import { isolateNpmEnv } from "./npm-env.mjs";

export function npmStagePresent(npmBin = "npm") {
  const result = spawnSync(npmBin, ["stage", "publish", "--help"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    env: isolateNpmEnv(),
  });
  return result.status === 0;
}

if (isMain(import.meta.url)) {
  if (!npmStagePresent(process.env.NPM_BIN ?? "npm")) {
    process.stderr.write(
      "this npm has no 'npm stage' command: 'npm stage publish --help' exited non-zero. DEC-331 stages with it. Nothing was staged.\n",
    );
    process.exitCode = 1;
  } else process.stdout.write("npm stage is present\n");
}
