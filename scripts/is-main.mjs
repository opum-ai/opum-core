// The one main guard every release and gate script uses (OCORE-18). Through a
// symlinked path a plain argv[1] comparison is false and the script would exit 0
// having decided nothing, which for a gate is a silent pass. Real paths on both
// sides; an absent argv[1] or a path that cannot be resolved is false, never a throw.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMain(importMetaUrl, argv1 = process.argv[1]) {
  try {
    return (
      Boolean(argv1) &&
      realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argv1)
    );
  } catch {
    return false;
  }
}
