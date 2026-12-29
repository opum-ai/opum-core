/**
 * The questions of `opum setup` in a terminal: yes or no, and a numbered list.
 *
 * One readline serves the questions that follow each other, so that lines typed
 * ahead aren't lost. A line that was entered while nothing was read is dropped;
 * one that was only begun goes to the question, as typed. `close()` must run before a program is started: while a
 * readline is open, Ctrl-C is a key and not a signal, so nothing else hears it.
 *
 * Ctrl-C, the end of input, a closed terminal and a stop signal all answer null.
 * The caller says what is installed and ends with 130. A stop that comes while no
 * question waits, such as Ctrl-C right after the last answer, is what `close()`
 * reports. Whether there is a person to ask is the caller's to know.
 */
import { createInterface, type Interface } from "node:readline";

import { ANSWER_Y_OR_N, noSuchName, noSuchNumber, wrap } from "./texts.js";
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

/** Someone else's text for the terminal: no control characters but line breaks, at most `most` long. */
export const printable = (text: string, most: number): string =>
  [...text.replaceAll("\t", " ").replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, "")].slice(0, most).join("");

/** What was typed, fit to be printed back: no control characters, and not long. */
const shown = (word: string): string => printable(word, 40);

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

/** Newer Node ends a line at these two, older Node keeps them in it: neither was an Enter. */
const SEPARATORS = /[\p{Zl}\p{Zp}]/u;

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function openQuestions(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Questions {
  let reader: Interface | null = null;
  let stopped = false;
  let asking = false;
  let listening = false;
  /** Typed before the question and not entered yet. */
  let begun = "";
  /** Something was typed that can't be passed on, so a bare Enter isn't a yes. */
  let doubt = false;
  /** The line being typed holds a line or paragraph separator, so it answers nothing. */
  let separated = false;
  const watch = (key: string | undefined): void => {
    if (SEPARATORS.test(key ?? "")) separated = true;
  };
  const typedAhead: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;

  const answer = (line: string | null): void => {
    const resolve = waiting;
    waiting = null;
    resolve?.(line);
  };

  const listen = (on: boolean): void => {
    if (on === listening) return;
    listening = on;
    for (const signal of STOP_SIGNALS) process[on ? "on" : "off"](signal, stop);
  };

  const release = (): void => {
    const open = reader;
    reader = null;
    typedAhead.length = 0;
    listen(false);
    input.off("keypress", watch);
    separated = false;
    open?.close();
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    // The caller's words begin on a line of their own.
    if (asking) output.write("\n");
    answer(null);
    release();
  }

  // Node asks for process.stderr when it closes any stream. Asked for the first time after the
  // terminal is gone, macOS waits forever to open it, so it is opened while the terminal is there.
  void process.stderr;

  // Kept after close: writing to a terminal that is gone must not end setup with a stack trace.
  input.on("error", stop);
  output.on("error", stop);
  // Before readline's own listener: at the end it hands over a half line as if it had been entered.
  input.on("end", stop);

  /**
   * What waits in the terminal was typed before the question. An Enter there
   * would answer it, so entered lines are dropped. A begun line is kept: without
   * it, the Enter that follows would read as a bare one, which means yes.
   */
  const readWaiting = async (terminal: NodeJS.ReadStream): Promise<void> => {
    const waited: Buffer[] = [];
    const keep = (data: Buffer | string): void => {
      waited.push(Buffer.from(data));
      // Ctrl-C and Ctrl-D still stop.
      if (/[\x03\x04]/.test(String(data))) stop();
    };
    terminal.setRawMode(true);
    terminal.on("data", keep).resume();
    await new Promise((later) => setTimeout(later, 30));
    terminal.off("data", keep);
    if (stopped) {
      terminal.setRawMode(false);
      terminal.pause();
      return;
    }
    const text = Buffer.concat(waited).toString("utf8");
    const rest = text.slice(Math.max(text.lastIndexOf("\r"), text.lastIndexOf("\n")) + 1);
    // Control and escape characters, and half a character, are not passed on.
    doubt = /[\p{Cc}\uFFFD]/u.test(rest) || SEPARATORS.test(rest);
    begun = doubt ? "" : rest;
  };

  /** Leaves no reader behind after a stop, so a later question answers at once. */
  const open = async (): Promise<void> => {
    if (stopped) return;
    listen(true);
    const terminal = input as NodeJS.ReadStream;
    if (terminal.isTTY) await readWaiting(terminal);
    if (stopped) return;
    const made = createInterface({ input, output });
    made.on("line", (line) => {
      if (stopped) return;
      // A character that is no answer, to either kind of question.
      const typed = separated ? "\0" : line;
      separated = false;
      if (waiting === null) typedAhead.push(typed);
      else answer(typed);
    });
    // Ctrl-Z does nothing at a question: it would end setup without a word, or hang `curl | sh`.
    made.on("SIGTSTP", () => {});
    made.on("error", stop);
    // Ctrl-C, Ctrl-D or the end of input; our own `release()` has let go of the reader first.
    made.on("close", () => {
      if (reader === made) stop();
    });
    // Ahead of readline, which may end the line at this very key.
    input.prependListener("keypress", watch);
    reader = made;
  };

  const ask = async (prompt: string): Promise<string | null> => {
    asking = true;
    if (reader === null) await open();
    const line = await new Promise<string | null>((resolve) => {
      if (reader === null) return resolve(null);
      reader.setPrompt(prompt);
      reader.prompt();
      if (begun !== "") reader.write(begun);
      begun = "";
      const early = typedAhead.shift();
      if (early === undefined) waiting = resolve;
      else {
        output.write(`${shown(early)}\n`);
        resolve(early);
      }
    });
    asking = false;
    return line;
  };

  /** After a wrong answer, what was pasted or typed behind it answers nothing. */
  const wrong = (text: string): void => {
    typedAhead.length = 0;
    output.write(wrap(text));
  };

  return {
    async confirm(text) {
      // Only the last line is the prompt: a prompt of one line is redrawn right in every terminal.
      const question = wrap(text);
      const asks = question.slice(question.lastIndexOf("\n") + 1);
      for (;;) {
        if (!stopped) output.write(question.slice(0, question.length - asks.length));
        const line = await ask(asks);
        if (line === null) return null;
        const value = doubt && line.trim() === "" ? null : parseYesNo(line);
        doubt = false;
        if (value !== null) return value;
        wrong(ANSWER_Y_OR_N);
      }
    },
    async pick(text, items) {
      const list = wrap(text);
      // The list once; a wrong answer repeats only its last line, which asks.
      const asks = list.slice(list.lastIndexOf("\n") + 1);
      if (!stopped) output.write(list.slice(0, list.length - asks.length));
      for (;;) {
        const line = await ask(asks);
        if (line === null) return null;
        doubt = false;
        const picked = parsePick(line, items);
        if ("names" in picked) return picked.names;
        wrong("wrongNumber" in picked ? noSuchNumber(picked.wrongNumber) : noSuchName(picked.wrongName));
      }
    },
    close() {
      release();
      return stopped ? "stopped" : "closed";
    },
  };
}
