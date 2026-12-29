/** Not built yet (step 6b). Not reachable from the opum command. */
import type { SetupDeps, SetupIo } from "./types.js";

export async function runSetup(_argv: readonly string[], _io: SetupIo, _deps: SetupDeps): Promise<number> {
  throw new Error("run is not built yet");
}
