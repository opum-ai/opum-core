/** Not built yet (step 6b). Not reachable from the opum command. */
import type { CheckDeps, CheckResult } from "./types.js";

export async function runChecks(_deps: CheckDeps): Promise<CheckResult> {
  throw new Error("checks is not built yet");
}
