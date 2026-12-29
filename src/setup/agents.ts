/** Not built yet (OCORE-87). Not reachable from the opum command. */
import type { Agents } from "./types.js";

export function createAgents(_options: { readonly packageRoot: string }): Agents {
  throw new Error("agents is not built yet");
}
