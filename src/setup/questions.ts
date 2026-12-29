/** Not built yet (OCORE-86). Not reachable from the opum command. */
import type { Questions } from "./types.js";

export function openQuestions(_input: NodeJS.ReadableStream, _output: { write(chunk: string): void }): Questions {
  throw new Error("questions is not built yet");
}
