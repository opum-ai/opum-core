/**
 * The questions of `opum setup` in a terminal: yes or no, and a numbered list.
 *
 * One readline serves the questions that follow each other, so that lines typed
 * ahead aren't lost. `close()` must run before a program is started: while a
 * readline is open, Ctrl-C is a key and not a signal, so nothing else hears it.
 *
 * Ctrl-C, the end of input, a closed terminal and a stop signal all answer null.
 * The caller says what is installed and ends with 130. A stop that comes while no
 * question waits, such as Ctrl-C right after the last answer, is what `close()`
 * reports. Whether there is a person to ask is the caller's to know.
 */
import { createInterface, type Interface } from "node:readline";

import { ANSWER_Y_OR_N, noSuchName, noSuchNumber } from "./texts.js";
import type { PickItem, Questions } from "./types.js";

export function parseYesNo(line: string): boolean | null {
  const answer = line.trim().toLowerCase();
  if (answer === "" || answer === "y" || answer === "yes") return true;
  return answer === "n" || answer === "no" ? false : null;
}

export type Picked =
  | { readonly names: readonly string[] }
  | { readonly wrongNumber: string }
  | { readonly wrongName: string };

/** What was typed, fit to be printed back: no control characters, and not long. */
const shown = (word: string): string => [...word.replace(/[\p{Cc}\p{Cf}]/gu, "")].slice(0, 40).join("");

/** Numbers or names with commas or spaces, or `all`. What is installed isn't chosen again. */
export function parsePick(line: string, items: readonly PickItem[]): Picked {
  const chosen = new Set<number>();
  let all = false;
  for (const word of line.split(/[\s,]+/).filter((part) => part !== "")) {
    const lower = word.toLowerCase();
    if (lower === "all") all = true;
    else if (/^\d+$/.test(word)) {
      const at = Number(word) - 1;
      if (at < 0 || at >= items.length) return { wrongNumber: shown(word) };
      chosen.add(at);
    } else {
      const at = items.findIndex((item) => item.name.toLowerCase() === lower);
      if (at < 0) return { wrongName: shown(word) };
      chosen.add(at);
    }
  }
  return {
    names: items.filter((item, at) => (all || chosen.has(at)) && !item.installed).map((item) => item.name),
  };
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function openQuestions(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Questions {
  let reader: Interface | null = null;
  let stopped = false;
  const typedAhead: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;

  const answer = (line: string | null): void => {
    const resolve = waiting;
    waiting = null;
    resolve?.(line);
  };

  const release = (): void => {
    const open = reader;
    reader = null;
    typedAhead.length = 0;
    if (open === null) return;
    for (const signal of STOP_SIGNALS) process.off(signal, stop);
    open.close();
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    // The caller's words begin on a line of their own.
    if (waiting !== null) output.write("\n");
    answer(null);
    release();
  }

  // Node asks for process.stderr when it closes any stream. Asked for the first time after the
  // terminal is gone, macOS waits forever to open it, so it is opened while the terminal is there.
  void process.stderr;

  // Kept after close: writing to a terminal that is gone must not end setup with a stack trace.
  input.on("error", stop);
  output.on("error", stop);

  const open = (): Interface => {
    const made = createInterface({ input, output });
    made.on("line", (line) => (waiting === null ? void typedAhead.push(line) : answer(line)));
    made.on("error", stop);
    // Ctrl-C, Ctrl-D or the end of input; our own `release()` has let go of the reader first.
    made.on("close", () => {
      if (reader === made) stop();
    });
    for (const signal of STOP_SIGNALS) process.on(signal, stop);
    return made;
  };

  const ask = (prompt: string): Promise<string | null> =>
    new Promise((resolve) => {
      if (stopped) return resolve(null);
      reader ??= open();
      reader.setPrompt(prompt);
      reader.prompt();
      const early = typedAhead.shift();
      if (early === undefined) waiting = resolve;
      else {
        output.write(`${early}\n`);
        resolve(early);
      }
    });

  return {
    async confirm(question) {
      for (;;) {
        const line = await ask(question);
        if (line === null) return null;
        const value = parseYesNo(line);
        if (value !== null) return value;
        output.write(ANSWER_Y_OR_N);
      }
    },
    async pick(list, items) {
      // The list once; a wrong answer repeats only its last line, which asks.
      const asks = list.slice(list.lastIndexOf("\n") + 1);
      if (!stopped) output.write(list.slice(0, list.length - asks.length));
      for (;;) {
        const line = await ask(asks);
        if (line === null) return null;
        const picked = parsePick(line, items);
        if ("names" in picked) return picked.names;
        output.write("wrongNumber" in picked ? noSuchNumber(picked.wrongNumber) : noSuchName(picked.wrongName));
      }
    },
    close() {
      release();
      return stopped;
    },
  };
}
