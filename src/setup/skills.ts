/** Not built yet (OCORE-87). Not reachable from the opum command. */
import type { ReadSkills } from "./types.js";

export function createSkillReader(_options: { readonly packageRoot: string }): ReadSkills {
  throw new Error("skills is not built yet");
}
