// OCORE-17, DEC-331 G2: the npm in use must carry `npm stage`. The proof is
// PRESENCE, never a version comparison: `npm stage publish --help` exits 0 where
// the command exists and non-zero where it does not, so a version string that
// can name two different byte-sets is never trusted. Run it before anything
// touches the registry.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function npmStagePresent(npmBin = "npm") {
  const result = spawnSync(npmBin, ["stage", "publish", "--help"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return result.status === 0;
}

// realpath on both sides: through a symlinked path the plain comparison is false and the
// script would exit 0 having decided nothing, which for a gate is a silent pass.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  if (!npmStagePresent(process.env.NPM_BIN ?? "npm")) {
    process.stderr.write(
      "this npm has no 'npm stage' command: 'npm stage publish --help' exited non-zero. DEC-331 stages with it. Nothing was staged.\n",
    );
    process.exitCode = 1;
  } else process.stdout.write("npm stage is present\n");
}
