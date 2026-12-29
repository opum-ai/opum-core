import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { openQuestions, parsePick, parseYesNo } from "../src/setup/questions.js";
import { wrap, PRODUCT_QUESTIONS, bunQuestion, skillList } from "../src/setup/texts.js";

/**
 * The questions of `opum setup`. Core runs under Node, so the compiled module
 * runs under `node`: over a pipe on every system, and in a real terminal (a
 * pseudo-terminal of Python's `pty`) on macOS and Linux.
 */

// A terminal test waits for real programs, and the build above them takes a while on Windows.
setDefaultTimeout(60_000);

const posix = process.platform !== "win32";
const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-ask-"));

const HARNESS = `
const fs = require("node:fs");
const { openQuestions } = require("./setup/questions.js");
const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const say = (line) => process.stdout.write("\\n" + line + "\\n");
(async () => {
  const questions = openQuestions(process.stdin, process.stdout);
  for (const step of spec) {
    if (step.fail) {
      // A stream that fails, as a terminal that is gone does.
      setTimeout(() => process[step.fail].emit("error", new Error("gone")), 200);
      continue;
    }
    if (step.close) {
      const ended = questions.close();
      if (ended === "closed") continue;
      if (ended !== "stopped") throw new Error(ended);
      process.stdout.write("STOPPED\\n"); process.exitCode = 130; break;
    }
    if (step.wait) { say("WAITING"); await new Promise((later) => setTimeout(later, step.wait)); continue; }
    if (step.npm) {
      // As setup runs npm: a start that is never forced, except on a second press.
      const { startProgramAsync } = require("./launcher/start-program.js");
      const result = await startProgramAsync(process.execPath, step.npm,
        { cwd: __dirname, show: true, neverForce: { onFirstPress: () => say("WAITING_FOR_NPM") } }, {});
      say("NPM " + result.outcome + " " + result.ending);
      if (result.outcome === "stopped") { process.exitCode = 130; break; }
      continue;
    }
    if (step.child) {
      const { startProgramAsync } = require("./launcher/start-program.js");
      const result = await startProgramAsync(process.execPath, step.child, { cwd: __dirname, timeoutMs: 30000, graceMs: 300 }, {});
      say("CHILD " + result.outcome);
      if (result.outcome === "stopped") { process.exitCode = 130; break; }
      continue;
    }
    const reply = step.list ? await questions.pick(step.list, step.items) : await questions.confirm(step.ask);
    if (reply === null) {
      process.stdout.write("STOPPED\\n"); process.exitCode = 130;
      if (step.on) continue;
      break;
    }
    say("RESULT " + JSON.stringify(reply));
  }
  questions.close();
})();
`;

/** Records its pid and stays until it is ended. */
const STAND_IN = `
require("node:fs").writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => {}, 60000);
`;

/** A stand-in for npm: asked to end, \`tidy\` finishes its work and ends, \`stubborn\` goes on. */
const NPM = `
const fs = require("node:fs");
const [mode, file] = process.argv.slice(2);
let asked = 0;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  console.log("NPM_ASKED " + ++asked);
  if (mode === "tidy" && asked === 1) setTimeout(() => { console.log("NPM_TIDIED"); process.exit(1); }, 1500);
});
fs.writeFileSync(file, String(process.pid));
setInterval(() => {}, 1000);
`;

/**
 * Runs a shell command as the leader of a session with its own terminal, waits
 * for texts and types. A command that doesn't end is reported as hung.
 */
const TERMINAL = `
import fcntl, json, os, pty, select, signal, struct, sys, termios, time
spec = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, spec.get("columns", 80), 0, 0))
    os.execv("/bin/sh", ["sh", "-c", spec["command"]])
seen, at, open_ = b"", 0, True
def read(limit):
    global seen
    if not open_:
        time.sleep(limit)
        return
    if select.select([fd], [], [], limit)[0]:
        try:
            data = os.read(fd, 4096)
        except OSError:
            data = b""
        if data:
            seen += data
        else:
            time.sleep(limit)
failed = None
for step in spec["steps"]:
    if "expect" in step:
        want, last = step["expect"].encode(), time.time() + 8
        while want not in seen[at:]:
            if time.time() > last:
                failed = "never saw " + step["expect"]
                break
            read(0.02)
        if failed:
            break
        at = seen.index(want, at) + len(want)
    elif "file" in step:
        last = time.time() + 8
        while not os.path.exists(step["file"]) and time.time() < last:
            read(0.02)
    elif "send" in step:
        os.write(fd, step["send"].encode())
    elif "signal" in step:
        os.kill(pid, getattr(signal, step["signal"]))
    elif "sleep" in step:
        last = time.time() + step["sleep"]
        while time.time() < last:
            read(0.02)
    elif "hangup" in step:
        os.close(fd)
        open_ = False
status, last = None, time.time() + 8
while status is None and time.time() < last:
    done, raw = os.waitpid(pid, os.WNOHANG)
    if done:
        status = os.waitstatus_to_exitcode(raw)
    read(0.02)
for _ in range(5):
    read(0.02)
if status is None:
    os.killpg(pid, signal.SIGKILL)
    failed = failed or "hung"
time.sleep(0.1)
try:
    os.killpg(pid, 0)
    left = True
except (ProcessLookupError, PermissionError):
    left = False
print(json.dumps({"status": status, "failed": failed, "left": left, "text": seen.decode("utf-8", "replace")}))
`;

beforeAll(() => {
  // The build's own settings, into a folder of this file, so that dist can't be stale.
  const root = join(__dirname, "..");
  const built = spawnSync(
    "node",
    [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.build.json"), "--outDir", base],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(built.stdout + built.stderr);
  writeFileSync(join(base, "harness.js"), HARNESS);
  writeFileSync(join(base, "stand-in.js"), STAND_IN);
  writeFileSync(join(base, "npm.js"), NPM);
  writeFileSync(join(base, "terminal.py"), TERMINAL);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let specs = 0;
function specFile(spec: object[]): string {
  const file = join(base, `spec-${++specs}.json`);
  writeFileSync(file, JSON.stringify(spec));
  return file;
}

type Step = { expect: string } | { send: string } | { signal: string } | { hangup: true } | { file: string } | { sleep: number };
interface Seen {
  readonly status: number | null;
  readonly failed: string | null;
  readonly left: boolean;
  readonly text: string;
}

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

function terminal(spec: object[], steps: Step[], more: { columns?: number; command?: (run: string) => string } = {}): Seen {
  const run = `node ${quoted(join(base, "harness.js"))} ${quoted(specFile(spec))}`;
  const command = more.command?.(run) ?? `exec ${run}`;
  const done = spawnSync("python3", [join(base, "terminal.py"), JSON.stringify({ command, steps, columns: more.columns })], {
    encoding: "utf8",
    timeout: 40_000,
  });
  if (done.status !== 0) throw new Error(done.stderr);
  return JSON.parse(done.stdout) as Seen;
}

/** Without the codes that move the cursor. */
const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

const results = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line.startsWith("RESULT ")).map((line) => line.slice(7));

/** Ended by itself with this code, and nothing of its session is left. */
function ended(seen: Seen, status: number): void {
  expect({ failed: seen.failed, status: seen.status, left: seen.left }, seen.text).toEqual({
    failed: null,
    status,
    left: false,
  });
}

const TASKS = PRODUCT_QUESTIONS.tasks;
/** What a terminal shows of it, without the space the answer follows. */
const ASKS = TASKS.trimEnd();
const NAMES = ["opum-output-styles", "proof-skills", "test-skills", "yaml-lsp"];
const ITEMS = NAMES.map((name) => ({ name, installed: false }));
const SKILLS = skillList(
  NAMES.map((name) => ({ name, text: `About ${name}`, needs: null, only: null, notes: [], installed: false })),
);
const LAST = 'Numbers with commas, "all", or Enter for none:';

describe("answers", () => {
  test("y, yes, n, no and Enter, in any case", () => {
    for (const yes of ["", "y", "Y", "yes", "YES", " y "]) expect(parseYesNo(yes)).toBe(true);
    for (const no of ["n", "N", "no", "No"]) expect(parseYesNo(no)).toBe(false);
    for (const wrong of ["j", "ye", "nope", "1", "é"]) expect(parseYesNo(wrong)).toBeNull();
  });

  test("numbers, names, all and nothing", () => {
    expect(parsePick("", ITEMS)).toEqual({ names: [] });
    expect(parsePick("3, 1,3", ITEMS)).toEqual({ names: ["opum-output-styles", "test-skills"] });
    expect(parsePick("Test-Skills 4", ITEMS)).toEqual({ names: ["test-skills", "yaml-lsp"] });
    expect(parsePick(" ALL ", ITEMS)).toEqual({ names: NAMES });
  });

  test("a number or a name that isn't on the list is refused", () => {
    expect(parsePick("1, 9", ITEMS)).toEqual({ wrongNumber: "9" });
    expect(parsePick("0", ITEMS)).toEqual({ wrongNumber: "0" });
    expect(parsePick("all, 5", ITEMS)).toEqual({ wrongNumber: "5" });
    expect(parsePick("yaml", ITEMS)).toEqual({ wrongName: "yaml" });
    expect(parsePick("1-3", ITEMS)).toEqual({ wrongName: "1-3" });
  });

  test("what is printed back has no control characters and is short", () => {
    expect(parsePick("ya\u001bml\u0007\u202e", ITEMS)).toEqual({ wrongName: "yaml" });
    expect(parsePick("a\u009bb\u200fc\u2066d\u0090e", ITEMS)).toEqual({ wrongName: "abcde" });
    expect(parsePick("x".repeat(50_000), ITEMS)).toEqual({ wrongName: "x".repeat(40) });
    expect(parsePick("9".repeat(500), ITEMS)).toEqual({ wrongNumber: "9".repeat(40) });
    // Whole characters, also those of two units.
    expect(parsePick("\u{1F600}".repeat(50), ITEMS)).toEqual({ wrongName: "\u{1F600}".repeat(40) });
  });

  test("what is installed isn't chosen again", () => {
    const items = ITEMS.map((item, at) => ({ ...item, installed: at === 1 }));
    expect(parsePick("all", items)).toEqual({ names: ["opum-output-styles", "test-skills", "yaml-lsp"] });
    expect(parsePick("2,3", items)).toEqual({ names: ["test-skills"] });
  });
});

// A stand-in for a terminal: the moment in which waiting input is dropped is too short to type into.
test("Ctrl-C and Ctrl-D that arrive while waiting input is dropped still stop", async () => {
  for (const key of ["\x03", "\x04", "n\x03", "n\x04"]) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = new PassThrough();
    const answer = openQuestions(input, output).confirm("One?");
    input.write(key);
    expect(await answer).toBeNull();
    // No question was shown; only the line end before the words of the caller.
    expect(String(output.read())).toBe("\n");
  }
}, 5_000);

test("half of a character isn't passed on, and the Enter after it is no yes", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  // A terminal at this end too, so that what readline is given shows up in the output.
  const output = Object.assign(new PassThrough(), { isTTY: true });
  let shown = "";
  output.on("data", (data) => (shown += String(data)));
  const questions = openQuestions(input, output);
  const answer = questions.confirm("One?");
  input.write(Buffer.from([0xc3]));
  await new Promise((later) => setTimeout(later, 200));
  input.write("\r");
  await new Promise((later) => setTimeout(later, 100));
  input.write("n\r");
  expect(await answer).toBe(false);
  expect(shown).toContain("Please answer y or n.");
  expect(shown).not.toContain("\ufffd");
  questions.close();
}, 5_000);

describe("over a pipe, on every system", () => {
  const piped = (spec: object[], input: string) =>
    spawnSync("node", [join(base, "harness.js"), specFile(spec)], { input, encoding: "utf8", timeout: 20_000 });

  test("answers that arrive at once are all read", () => {
    const done = piped([{ ask: TASKS }, { ask: TASKS }, { list: SKILLS, items: ITEMS }], "n\r\n\r\n2\r\n");
    expect(results(done.stdout)).toEqual(["false", "true", '["proof-skills"]']);
    expect(done.status).toBe(0);
  });

  test("a last line without its end is no answer", () => {
    const done = piped([{ ask: TASKS }], "y");
    expect(results(done.stdout)).toEqual([]);
    expect(done.status).toBe(130);
  });

  test("the end of input stops with 130", () => {
    const done = piped([{ ask: TASKS }, { ask: TASKS }], "n\n");
    expect(results(done.stdout)).toEqual(["false"]);
    expect(done.stdout).toContain("STOPPED");
    expect(done.status).toBe(130);
  });

  test("an input with nothing in it stops too", () => {
    const done = piped([{ wait: 300 }, { ask: TASKS }], "");
    expect(done.stdout).toContain("STOPPED");
    expect(done.status).toBe(130);
  });
});

describe.skipIf(!posix)("in a terminal", () => {
  test("a typed answer, Enter, a wrong answer and a list", () => {
    const seen = terminal(
      [{ ask: TASKS }, { ask: TASKS }, { list: SKILLS, items: ITEMS }],
      [
        { expect: ASKS },
        { send: "n\r" },
        { expect: ASKS },
        { send: "maybe\r" },
        { expect: "Please answer y or n." },
        { expect: ASKS },
        { send: "\r" },
        { expect: LAST },
        { send: "9\r" },
        { expect: "There is no number 9. Please try again." },
        { expect: LAST },
        { send: "yaml\r" },
        { expect: 'There is no skill "yaml". Please try again.' },
        { expect: LAST },
        { send: "1, test-skills\r" },
      ],
    );
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false", "true", '["opum-output-styles","test-skills"]']);
    // The list is shown once; a wrong answer repeats only the line that asks.
    expect(seen.text.split("About proof-skills").length).toBe(2);
    expect(seen.text.split(LAST).length).toBeGreaterThanOrEqual(4);
  });

  for (const [what, key, value] of [
    ["y", "y\r", "true"],
    ["n", "n\r", "false"],
    ["Enter", "\r", "true"],
  ] as const) {
    test(`Tasks, Context and Tracker, each answered with ${what}`, () => {
      const asked = Object.values(PRODUCT_QUESTIONS);
      expect(asked.length).toBe(3);
      const seen = terminal(
        asked.map((ask) => ({ ask })),
        asked.flatMap((ask) => [{ expect: ask.trimEnd() }, { send: key }]),
      );
      ended(seen, 0);
      expect(results(seen.text)).toEqual([value, value, value]);
    });
  }

  test("after close(), the next question reads the terminal again", () => {
    const seen = terminal(
      [{ ask: "One?" }, { close: true }, { ask: "Two?" }],
      [{ expect: "One?" }, { send: "n\r" }, { expect: "Two?" }, { send: "n\r" }],
    );
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false", "false"]);
  });

  test("lines typed ahead are all read", () => {
    const seen = terminal([{ ask: "One?" }, { ask: "Two?" }, { ask: "Three?" }], [{ expect: "One?" }, { send: "n\ry\rn\r" }]);
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false", "true", "false"]);
    // An answer that was typed ahead is shown behind its question.
    expect(plain(seen.text)).toContain("Two?y");
    expect(plain(seen.text)).toContain("Three?n");
  });

  test("an answer typed ahead is shown without control characters", () => {
    const seen = terminal([{ ask: "One?" }, { ask: "Two?" }], [{ expect: "One?" }, { send: "n\ry\u009bes\r" }, { expect: "Please answer" }, { send: "n\r" }]);
    ended(seen, 0);
    expect(plain(seen.text)).toContain("Two?yes");
    expect(seen.text).not.toContain("Two?y\u009b");
  });

  test("pasted text answers no question after the first wrong line", () => {
    const asked = [{ ask: "One?" }, { ask: "Two?" }, { ask: "Three?" }];
    const seen = terminal(asked, [
      { expect: "One?" },
      { send: "Dear Sam,\r\rhow are you\r\ryes\r" },
      { expect: "Please answer y or n." },
      { expect: "One?" },
      { send: "n\r" },
      { expect: "Two?" },
      { send: "n\r" },
      { expect: "Three?" },
      { send: "n\r" },
    ]);
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false", "false", "false"]);
  });

  test("Enter pressed while nothing is read answers nothing", () => {
    const seen = terminal(
      [{ ask: "One?" }, { close: true }, { wait: 500 }, { ask: "Two?" }],
      [{ expect: "One?" }, { send: "n\r" }, { expect: "WAITING" }, { send: "\r\ry\r" }, { expect: "Two?" }, { send: "n\r" }],
    );
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false", "false"]);
  });

  for (const [what, typed, value] of [
    ["`n` begun before the question, Enter after it: no", "n", "false"],
    ["`y` begun before the question, Enter after it: yes", "y", "true"],
    ["an entered `y` is dropped, the `n` begun behind it counts", "y\rn", "false"],
  ] as const) {
    test(what, () => {
      const seen = terminal(
        [{ wait: 700 }, { ask: TASKS }],
        [{ expect: "WAITING" }, { send: typed }, { expect: ASKS }, { sleep: 0.3 }, { send: "\r" }],
      );
      ended(seen, 0);
      expect(results(seen.text)).toEqual([value]);
    });
  }

  test("a line begun before the first question doesn't come back at the second", () => {
    const seen = terminal(
      [{ wait: 700 }, { ask: "One?" }, { ask: "Two?" }],
      [{ expect: "WAITING" }, { send: "n" }, { expect: "One?" }, { sleep: 0.3 }, { send: "\r" }, { expect: "Two?" }, { send: "\r" }],
    );
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false", "true"]);
  });

  for (const [what, separator] of [["line", "\u2028"], ["paragraph", "\u2029"]] as const) {
    test(`a pasted ${what} separator is no Enter: not on an open question`, () => {
      for (const paste of [`y${separator}\r`, `${separator}\r`]) {
        const seen = terminal(
          [{ ask: TASKS }],
          [{ expect: ASKS }, { send: paste }, { expect: "Please answer y or n." }, { expect: ASKS }, { send: "n\r" }],
        );
        ended(seen, 0);
        expect(results(seen.text)).toEqual(["false"]);
      }
    });

    test(`a pasted ${what} separator is no Enter: not before the question`, () => {
      for (const paste of [`y${separator}`, separator]) {
        const seen = terminal(
          [{ wait: 700 }, { ask: TASKS }],
          [{ expect: "WAITING" }, { send: paste }, { expect: ASKS }, { sleep: 0.3 }, { send: "n\r" }],
        );
        ended(seen, 0);
        expect(results(seen.text)).toEqual(["false"]);
      }
    });
  }

  test("Enter alone before the question answers nothing", () => {
    const seen = terminal(
      [{ wait: 700 }, { ask: TASKS }],
      [{ expect: "WAITING" }, { send: "\r" }, { expect: ASKS }, { sleep: 0.3 }, { send: "n\r" }],
    );
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false"]);
    expect(seen.text).not.toContain("Please answer");
  });

  test("a begun line with an arrow key is dropped, and the first bare Enter after it is no yes", () => {
    const seen = terminal(
      [{ wait: 700 }, { ask: TASKS }],
      [
        { expect: "WAITING" },
        { send: "n\x1b[D" },
        { expect: ASKS },
        { sleep: 0.3 },
        { send: "\r" },
        { expect: "Please answer y or n." },
        { expect: ASKS },
        // Asked once; from then on Enter means yes again.
        { send: "\r" },
      ],
    );
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["true"]);
    // The terminal's own echo shows the key as `^[[D`; readline must not have been given it.
    expect(seen.text).not.toContain("n\x1b[D");
  });

  for (const [how, command] of [
    ["", undefined],
    [" through `curl | sh`", (run: string) => `echo ${quoted(`${run} </dev/tty`)} | sh`],
    // A shell that would take the terminal back, and then hand it over again with `fg`.
    [" in a shell with job control", (run: string) => `set -m; ${run}; code=$?; if [ $code -gt 140 ]; then fg; else exit $code; fi`],
  ] as const) {
    test(`Ctrl-Z at a question does nothing${how}`, () => {
      const seen = terminal(
        [{ ask: TASKS }],
        [{ expect: ASKS }, { send: "\x1a" }, { sleep: 0.5 }, { send: "n\r" }],
        command === undefined ? {} : { command },
      );
      ended(seen, 0);
      expect(results(seen.text)).toEqual(["false"]);
    });
  }

  for (const [how, command] of [
    ["", undefined],
    [" where the hangup signal is ignored", (run: string) => `trap '' HUP; exec ${run}`],
  ] as const) {
    test(`a half line is no answer when the terminal closes${how}`, () => {
      const seen = terminal(
        [{ ask: TASKS }, { close: true }],
        [{ expect: ASKS }, { send: "y" }, { expect: "y" }, { hangup: true }],
        command === undefined ? {} : { command },
      );
      ended(seen, 130);
    });
  }

  test("after a stop, a further question and list answer at once", () => {
    const seen = terminal(
      [{ ask: "One?", on: true }, { ask: "Two?", on: true }, { list: SKILLS, items: ITEMS, on: true }, { close: true }],
      [{ expect: "One?" }, { send: "\x03" }],
    );
    ended(seen, 130);
    expect(seen.text.split("STOPPED").length).toBe(5);
    expect(seen.text).not.toContain("Two?");
    expect(seen.text).not.toContain("About proof-skills");
  });

  test("after a stop, Ctrl-C ends setup as usual", () => {
    const seen = terminal(
      [{ ask: "One?", on: true }, { ask: "Two?", on: true }, { wait: 6000 }],
      [{ expect: "One?" }, { send: "\x03" }, { expect: "WAITING" }, { send: "\x03" }],
    );
    ended(seen, -2);
  });

  test("an input that fails stops the question", () => {
    const seen = terminal([{ fail: "stdin" }, { ask: TASKS }], []);
    ended(seen, 130);
    expect(seen.text).toContain("STOPPED");
  });

  for (const stream of ["stdin", "stdout"] as const) {
    test(`${stream} failing after close() doesn't end setup`, () => {
      const seen = terminal(
        [{ ask: TASKS }, { close: true }, { fail: stream }, { wait: 500 }],
        [{ expect: ASKS }, { send: "n\r" }],
      );
      ended(seen, 0);
    });
  }


  for (const [what, step] of [
    ["Ctrl-C", { send: "\x03" }],
    ["Ctrl-D", { send: "\x04" }],
    ["SIGINT from outside", { signal: "SIGINT" }],
    ["SIGTERM", { signal: "SIGTERM" }],
  ] as const) {
    test(`${what} at a question stops with 130 and leaves nothing running`, () => {
      const seen = terminal([{ ask: TASKS }, { ask: "Next?" }], [{ expect: ASKS }, step]);
      ended(seen, 130);
      // The caller's words begin on a line of their own.
      expect(seen.text).toContain("\nSTOPPED");
      expect(seen.text).not.toContain("Next?");
    });
  }

  test("a closed terminal ends it with 130", () => {
    ended(terminal([{ ask: TASKS }], [{ expect: ASKS }, { hangup: true }]), 130);
  });

  test("a closed terminal ends it where the hangup signal is ignored", () => {
    const seen = terminal([{ ask: TASKS }], [{ expect: ASKS }, { hangup: true }], {
      command: (run) => `trap '' HUP; exec ${run}`,
    });
    ended(seen, 130);
  });

  test("through `curl | sh`: the answers come from /dev/tty, and the script gets 130 after Ctrl-C", () => {
    const piped = (run: string) => `echo ${quoted(`trap ':' INT; ${run} </dev/tty; echo "script got $?"`)} | sh`;
    const answered = terminal([{ ask: TASKS }], [{ expect: ASKS }, { send: "n\r" }], { command: piped });
    ended(answered, 0);
    expect(results(answered.text)).toEqual(["false"]);
    expect(answered.text).toContain("script got 0");
    const stopped = terminal([{ ask: TASKS }], [{ expect: ASKS }, { send: "\x03" }], { command: piped });
    expect(stopped.text).toContain("script got 130");
  });

  test("after close(), Ctrl-C reaches a program that is running", () => {
    const pidFile = join(base, "child.pid");
    const seen = terminal(
      [{ ask: TASKS }, { close: true }, { child: [join(base, "stand-in.js"), pidFile] }],
      [{ expect: ASKS }, { send: "y\r" }, { file: pidFile }, { send: "\x03" }],
    );
    ended(seen, 130);
    expect(seen.text).toContain("CHILD stopped");
    expect(existsSync(pidFile)).toBe(true);
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
  });

  /** The question is answered and the reader closed; then npm runs, and Ctrl-C is pressed. */
  const handOver = (mode: "tidy" | "stubborn", presses: Step[]) => {
    const pidFile = join(base, `npm-${mode}.pid`);
    const seen = terminal(
      [{ ask: TASKS }, { close: true }, { npm: [join(base, "npm.js"), mode, pidFile] }],
      [{ expect: ASKS }, { send: "y\r" }, { file: pidFile }, ...presses],
    );
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
    return seen;
  };

  test("after close(), one Ctrl-C asks npm once and waits for it", () => {
    const seen = handOver("tidy", [{ send: "\x03" }, { expect: "WAITING_FOR_NPM" }]);
    ended(seen, 130);
    expect(seen.text).toContain("NPM_ASKED 1");
    expect(seen.text).not.toContain("NPM_ASKED 2");
    expect(seen.text).toContain("NPM_TIDIED");
    expect(seen.text).toContain("NPM stopped asked");
  });

  test("after close(), a second Ctrl-C ends an npm that goes on", () => {
    const seen = handOver("stubborn", [
      { send: "\x03" },
      { expect: "NPM_ASKED 1" },
      // Later than the second within which the same press arrives twice under `npm exec`.
      { sleep: 1.5 },
      { send: "\x03" },
    ]);
    ended(seen, 130);
    expect(seen.text).toContain("NPM stopped forced");
  });

  test("after close(), Ctrl-C ends setup as usual", () => {
    const seen = terminal(
      [{ ask: TASKS }, { close: true }, { wait: 6000 }],
      [{ expect: ASKS }, { send: "y\r" }, { expect: "WAITING" }, { send: "\x03" }],
    );
    // Ended by the signal itself; Python counts that as minus its number.
    ended(seen, -2);
  });

  test("Ctrl-C that comes with the last answer is reported by close()", () => {
    const seen = terminal(
      [{ ask: TASKS }, { close: true }, { wait: 300 }],
      [{ expect: ASKS }, { send: "y\r\x03" }],
    );
    ended(seen, 130);
    expect(results(seen.text)).toEqual(["true"]);
    expect(seen.text).not.toContain("WAITING");
  });

  test("a narrow window: a long question, a correction and an answer", () => {
    const long = bunQuestion("1.2.0");
    const seen = terminal([{ ask: long }], [{ expect: "[Y/n]" }, { send: "x\x7fn\r" }], { columns: 24 });
    ended(seen, 0);
    expect(results(seen.text)).toEqual(["false"]);
    // Broken at 80 columns, the answer behind the question's last line.
    const [head, tail] = wrap(long).trimEnd().split("\n");
    expect(seen.text).toContain(head as string);
    expect(seen.text).toContain(tail as string);
  });
});
