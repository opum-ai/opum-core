import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import ts from "typescript";

import { windowsTreeKill, type AsyncStartResult } from "../src/launcher/start-program.js";

/**
 * startProgramAsync with real processes. Core runs under Node, so a driver
 * under `node` runs the compiled module; the stand-ins record their own pids.
 */

const posixTest = test.skipIf(process.platform === "win32");
const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-start-"));
const started: ChildProcess[] = [];

/** `<role> <folder> <mode>`: records itself in `<folder>/<role>.<pid>` once ready. */
const STAND_IN = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const [role, folder, mode] = process.argv.slice(2);
const stubborn = mode === "stubborn" || (mode === "stubborn-child" && role === "child");
if (stubborn) for (const s of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) process.on(s, () => {});
// Needs a moment to tidy up, and says when it has. Like npm, it gives up if asked twice.
let asked = false;
if (mode === "tidy" || mode === "slow-tidy") process.on("SIGTERM", () => {
  if (asked) process.exit(1);
  asked = true;
  fs.writeFileSync(folder + "/asked-" + role, "");
  setTimeout(() => {
    fs.writeFileSync(folder + "/tidied-" + role, "");
    process.exit(0);
  }, mode === "tidy" ? 800 : 6_500);
});
const ready = () => fs.writeFileSync(folder + "/" + role + "." + process.pid, "");
const starts = () => fs.readdirSync(folder).filter((n) => n.startsWith("parent.")).length;
if (mode === "report") {
  ready();
  let input = "";
  process.stdin.on("data", (d) => (input += d)).on("end", () => console.log(JSON.stringify(
    { path: process.env.PATH, git: process.env.GIT_TERMINAL_PROMPT, input, cwd: process.cwd() })));
} else if (mode === "fail" || mode === "fail-once") {
  ready();
  console.error("no luck");
  process.exitCode = mode === "fail" || starts() === 1 ? 3 : 0;
} else if (mode === "finish") {
  ready();
  setTimeout(() => { fs.writeFileSync(folder + "/done", ""); process.exit(0); }, 2_500);
} else if (mode === "wrapper" && role === "parent") {
  // Ends at once when asked; the program it started still has to tidy up.
  spawn(process.execPath, [__filename, "child", folder, "slow-tidy"], { stdio: "ignore" });
  ready();
  setTimeout(() => {}, 60_000);
} else {
  if (role === "parent") {
    const child = spawn(process.execPath, [__filename, "child", folder, mode], { stdio: "inherit" });
    if (mode === "leave") {
      child.unref();
      const wait = () => fs.readdirSync(folder).some((n) => n.startsWith("child.")) ? process.exit(0) : setTimeout(wait, 10);
      wait();
    }
  }
  ready();
  setTimeout(() => {}, 60_000);
}
`;

/** Runs every start of its spec at once, beside a bystander in its own group. */
const DRIVER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { startProgramAsync } = require("./start-program.js");
const spec = JSON.parse(process.argv[2]);
// Every signal and probe sent to a process group, with what came back.
const groups = [];
const kill = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (pid >= 0) return kill(pid, signal);
  try { kill(pid, signal); groups.push([pid, signal, "sent"]); return true; }
  catch (error) { groups.push([pid, signal, error.code]); throw error; }
};
const near = spawn(process.execPath, ["-e", "for(const s of ['SIGINT','SIGTERM','SIGHUP','SIGQUIT'])process.on(s,()=>{});setTimeout(()=>{},10000)"], { stdio: "ignore" });
if (spec.exitAfter) setTimeout(() => process.exit(7), spec.exitAfter);
const events = [];
for (const { options } of spec.runs)
  if (options.neverForce) Object.assign(options.neverForce, {
    onFirstPress: () => events.push("first press"), onStillWorking: () => events.push("still working") });
Promise.all(spec.runs.map((r) => startProgramAsync(r.file, r.argv, r.options, r.env || {})))
  // Asked while this driver runs: on Windows its own children end with it.
  .then((results) => setTimeout(() => {
    const nearLives = near.exitCode === null && near.signalCode === null;
    near.kill("SIGKILL");
    console.log(JSON.stringify({ results, nearLives, groups, events, left: process.listenerCount("SIGINT") }));
  }, 200));
`;

/**
 * One start in a process that never used stdout or stderr, as Core may not have.
 * It leaves a file when the start has returned.
 */
const QUIET_DRIVER = `
const fs = require("node:fs");
const { startProgramAsync } = require("./start-program.js");
const [folder, never] = process.argv.slice(2);
startProgramAsync(process.execPath, [__dirname + "/stand-in.js", "parent", folder, "finish"],
  { cwd: folder, ...(never === "never" ? { neverForce: {} } : { timeoutMs: 60000 }) }, {})
  .then(() => fs.writeFileSync(folder + "/returned", ""));
`;

/** Runs a command in its own terminal, closes it once a file appears, and says whether the command ended. */
const PSEUDO_TERMINAL = `
import os, pty, signal, sys, time
ready, command = sys.argv[1], sys.argv[2:]
pid, terminal = pty.fork()
if pid == 0:
    os.execv(command[0], command)
def wait(done, seconds):
    last = time.time() + seconds
    while time.time() < last:
        if done():
            return True
        time.sleep(0.05)
    return False
wait(lambda: any(name.startswith("parent.") for name in os.listdir(ready)), 15)
os.close(terminal)
if wait(lambda: os.waitpid(pid, os.WNOHANG)[0] == pid, 20):
    print("ended")
else:
    os.kill(pid, signal.SIGKILL)
    print("hung")
`;

beforeAll(() => {
  writeFileSync(join(base, "quiet-driver.js"), QUIET_DRIVER);
  writeFileSync(join(base, "pseudo-terminal.py"), PSEUDO_TERMINAL);
  const source = readFileSync(join(__dirname, "..", "src", "launcher", "start-program.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  writeFileSync(join(base, "start-program.js"), compiled.outputText);
  writeFileSync(join(base, "driver.js"), DRIVER);
  writeFileSync(join(base, "stand-in.js"), STAND_IN);
});

afterAll(() => {
  // Only pids that this file's own programs recorded.
  for (const folder of readdirSync(base, { withFileTypes: true }))
    if (folder.isDirectory())
      for (const { pid } of records(join(base, folder.name))) end(pid);
  for (const child of started) child.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function end(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function records(folder: string): Array<{ role: string; pid: number }> {
  return readdirSync(folder)
    .map((name) => /^(parent|child)\.(\d+)$/.exec(name))
    .filter((hit) => hit !== null)
    .map((hit) => ({ role: hit[1] as string, pid: Number(hit[2]) }));
}

async function until(done: () => boolean, what: string): Promise<void> {
  const last = Date.now() + 8_000;
  while (!done()) {
    if (Date.now() > last) throw new Error(`timed out: ${what}`);
    await new Promise((later) => setTimeout(later, 20));
  }
}

/** All of `count` recorded processes end. */
async function allGone(folder: string, count: number): Promise<void> {
  const pids = records(folder).map(({ pid }) => pid);
  expect(pids.length).toBe(count);
  await until(() => !pids.some(alive), `still running: ${pids.filter(alive).join(" ")}`);
}

let folders = 0;
function run(mode: string, options: object = {}, more: { env?: object; path?: string; times?: number; exitAfter?: number } = {}) {
  const made = Array.from({ length: more.times ?? 1 }, () => {
    const folder = join(base, `run-${++folders}`);
    mkdirSync(folder);
    return folder;
  });
  const runs = made.map((folder) => ({
    file: process.platform === "win32" ? "node.exe" : "node",
    argv: [join(base, "stand-in.js"), "parent", folder, mode],
    options: { cwd: folder, timeoutMs: 8_000, graceMs: 300, ...options },
    env: more.env,
  }));
  const driver = spawn("node", [join(base, "driver.js"), JSON.stringify({ runs, exitAfter: more.exitAfter })], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, ...(more.path === undefined ? {} : { PATH: more.path }) },
  });
  started.push(driver);
  let out = "";
  driver.stdout.on("data", (chunk) => (out += chunk));
  const done = new Promise<number | null>((settle) => driver.on("close", settle)).then((code) => {
    const parsed = code === 0 ? (JSON.parse(out) as { results: AsyncStartResult[]; nearLives: boolean; left: number; groups: Array<[number, unknown, string]>; events: string[] }) : null;
    return { code, nearLives: parsed?.nearLives, results: parsed?.results ?? [], left: parsed?.left, groups: parsed?.groups ?? [], events: parsed?.events };
  });
  return { folder: made[0] as string, folders: made, driver, done };
}

/** A process of someone else, in a group of its own. */
function stranger(): ChildProcess {
  const child = spawn("node", ["-e", "setTimeout(()=>{},60000)"], { detached: true, stdio: "ignore" });
  started.push(child);
  return child;
}

test("a failure is tried once more; the second result counts", async () => {
  const once = run("fail-once", { retry: true });
  expect((await once.done).results[0]).toMatchObject({ outcome: "done", status: 0, tries: 2 });
  expect(records(once.folder).length).toBe(2);

  const twice = run("fail", { retry: true });
  const { results, left } = await twice.done;
  expect(results[0]).toMatchObject({ outcome: "failed", status: 3, tries: 2, stderr: "no luck\n" });
  expect(records(twice.folder).length).toBe(2);
  expect(left).toBe(0);

  const single = run("fail");
  expect((await single.done).results[0]).toMatchObject({ outcome: "failed", tries: 1 });
  expect(records(single.folder).length).toBe(1);
});

test("a program that can't start is a failed result, not an exception", async () => {
  const gone = run("report", { cwd: join(base, "no-such-folder"), retry: true });
  const result = (await gone.done).results[0];
  expect(result).toMatchObject({ outcome: "failed", status: null, tries: 2 });
  expect(result?.error).toContain("ENOENT");
});

test("at the limit the program and its own child end, on each of two tries", async () => {
  const other = stranger();
  const hung = run("hang", { timeoutMs: 3_000, retry: true });
  const { results, nearLives } = await hung.done;
  expect(results[0]).toMatchObject({ outcome: "timed-out", tries: 2 });
  await allGone(hung.folder, 4);
  expect(nearLives).toBe(true);
  expect(alive(other.pid as number)).toBe(true);
}, 30_000);

posixTest("a program or a child that ignores the first signal is forced", async () => {
  for (const mode of ["stubborn", "stubborn-child"]) {
    const hung = run(mode, { timeoutMs: 3_000 });
    expect((await hung.done).results[0]).toMatchObject({ outcome: "timed-out" });
    await allGone(hung.folder, 2);
  }
}, 30_000);

test("a child left holding the output doesn't hold up the result, and ends where it can", async () => {
  const left = run("leave");
  expect((await left.done).results[0]).toMatchObject({ outcome: "done", status: 0 });
  // Windows: taskkill can't find the children of a program that has ended.
  if (process.platform !== "win32") await allGone(left.folder, 2);
});

posixTest("Ctrl-C, Ctrl-\\, SIGTERM and a closed terminal end every program, without a retry", async () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
    const other = stranger();
    const both = run("stubborn-child", { retry: true }, { times: 2 });
    await until(() => both.folders.every((folder) => records(folder).length === 2), "not ready");
    expect(both.folders.flatMap(records).every(({ pid }) => alive(pid))).toBe(true);
    // A terminal signals the whole group of the program in front.
    process.kill(-(both.driver.pid as number), signal);
    const { results, nearLives, left } = await both.done;
    expect(results).toMatchObject([
      { outcome: "stopped", signal, tries: 1 },
      { outcome: "stopped", signal, tries: 1 },
    ]);
    for (const folder of both.folders) await allGone(folder, 2);
    expect(left).toBe(0);
    expect(nearLives).toBe(true);
    expect(alive(other.pid as number)).toBe(true);
  }
}, 30_000);

posixTest("a group that is gone is not signalled again", async () => {
  const short = run("fail");
  const { groups } = await short.done;
  expect(groups.map(([, , answer]) => answer)).toEqual(["ESRCH"]);
});

posixTest("the same signal arriving twice at once doesn't force", async () => {
  const tidy = run("tidy", { graceMs: 60_000 });
  await until(() => records(tidy.folder).length === 2, "not ready");
  tidy.driver.kill("SIGINT");
  await new Promise((later) => setTimeout(later, 50));
  tidy.driver.kill("SIGINT");
  expect((await tidy.done).results[0]).toMatchObject({ outcome: "stopped" });
  await allGone(tidy.folder, 2);
  expect(readdirSync(tidy.folder).filter((name) => name.startsWith("tidied-")).length).toBe(2);
});

posixTest("a signal after the limit doesn't ask a second time", async () => {
  const tidy = run("tidy", { timeoutMs: 3_000, graceMs: 60_000 });
  await until(() => readdirSync(tidy.folder).filter((name) => name.startsWith("asked-")).length === 2, "not asked");
  tidy.driver.kill("SIGINT");
  expect((await tidy.done).results[0]).toMatchObject({ outcome: "stopped" });
  expect(readdirSync(tidy.folder).filter((name) => name.startsWith("tidied-")).length).toBe(2);
}, 30_000);

posixTest("a second signal doesn't wait for the grace time", async () => {
  const hung = run("stubborn", { graceMs: 60_000 });
  await until(() => records(hung.folder).length === 2, "not ready");
  hung.driver.kill("SIGINT");
  await new Promise((later) => setTimeout(later, 1_300));
  hung.driver.kill("SIGINT");
  expect((await hung.done).results[0]).toMatchObject({ outcome: "stopped" });
  await allGone(hung.folder, 2);
});

posixTest("when Core exits during a run, the programs are forced to end", async () => {
  const cut = run("stubborn", {}, { exitAfter: 3_000 });
  expect((await cut.done).code).toBe(7);
  await allGone(cut.folder, 2);
}, 30_000);

posixTest("no input, no Git questions, the folder given, and the cleaned PATH", async () => {
  const project = join(base, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  const path = [join(project, "bin"), process.env.PATH].join(delimiter);
  mkdirSync(join(project, "bin"));
  const report = run("report", {}, { env: { startFolder: project, home: join(base, "home") }, path });
  const seen = JSON.parse((await report.done).results[0]?.stdout ?? "") as Record<string, string>;
  expect(seen).toMatchObject({ git: "0", input: "", cwd: report.folder });
  expect(seen.path).not.toContain(project);
  expect(existsSync(join(project, "bin"))).toBe(true);
});

const pause = (ms: number) => new Promise((later) => setTimeout(later, ms));
const unforced = (more: object = {}) => ({ timeoutMs: undefined, graceMs: undefined, neverForce: {}, ...more });

posixTest("never forced: one press asks once and waits past any grace time", async () => {
  const slow = run("slow-tidy", unforced());
  await until(() => records(slow.folder).length === 2, "not ready");
  slow.driver.kill("SIGINT");
  const { results, events } = await slow.done;
  expect(results[0]).toMatchObject({ outcome: "stopped", ending: "asked", status: 0 });
  expect(events).toEqual(["first press"]);
  expect(readdirSync(slow.folder).filter((name) => name.startsWith("tidied-")).length).toBe(2);
}, 30_000);

posixTest("never forced: only a second press, given later, forces", async () => {
  const hung = run("stubborn", unforced());
  await until(() => records(hung.folder).length === 2, "not ready");
  hung.driver.kill("SIGINT");
  await pause(50);
  hung.driver.kill("SIGINT");
  await pause(1_300);
  expect(records(hung.folder).every(({ pid }) => alive(pid))).toBe(true);
  hung.driver.kill("SIGINT");
  expect((await hung.done).results[0]).toMatchObject({ outcome: "stopped", ending: "forced" });
  await allGone(hung.folder, 2);
}, 30_000);

posixTest("never forced: a closed terminal sends nothing, and the program finishes", async () => {
  const closed = run("finish", unforced({ neverForce: { stillWorkingMs: 1_800 } }));
  await until(() => records(closed.folder).length === 1, "not ready");
  closed.driver.kill("SIGHUP");
  await pause(1_300);
  closed.driver.kill("SIGHUP");
  const { results, events, groups } = await closed.done;
  expect(results[0]).toMatchObject({ outcome: "stopped", signal: "SIGHUP", ending: "own", status: 0 });
  expect(groups.filter(([, signal]) => signal !== 0)).toEqual([]);
  expect(events).toEqual([]);
  expect(existsSync(join(closed.folder, "done"))).toBe(true);
}, 30_000);

posixTest("never forced: says once that it is still working, and no result is asked for twice", async () => {
  const long = run("finish", unforced({ neverForce: { stillWorkingMs: 300 } }));
  const { results, events } = await long.done;
  expect(results[0]).toMatchObject({ outcome: "done", ending: "own", tries: 1 });
  expect(events).toEqual(["still working"]);
}, 30_000);

posixTest("never forced: Core's own exit leaves the program running", async () => {
  const cut = run("finish", unforced(), { exitAfter: 1_000 });
  expect((await cut.done).code).toBe(7);
  await until(() => existsSync(join(cut.folder, "done")), "did not finish");
}, 30_000);

test("taskkill is started only by its full path", () => {
  expect(windowsTreeKill(42, "D:\\Win")).toEqual({
    file: "D:\\Win\\System32\\taskkill.exe",
    argv: ["/T", "/F", "/PID", "42"],
  });
  for (const root of [undefined, "", "Windows", ".\\x", "\\Windows"])
    expect(windowsTreeKill(1234, root).file).toBe("C:\\Windows\\System32\\taskkill.exe");
});

// Pipes don't show it: only a closed terminal can't be opened again.
for (const way of ["never", "limit"])
  test.skipIf(process.platform !== "darwin")(`after the terminal closes, Core still ends (${way})`, async () => {
    const folder = mkdtempSync(join(base, "pty-"));
    const python = spawn("python3", [join(base, "pseudo-terminal.py"), folder, Bun.which("node") as string, join(base, "quiet-driver.js"), folder, way], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let said = "";
    python.stdout.on("data", (chunk) => (said += chunk));
    await new Promise((done) => python.on("close", done));
    expect(said.trim()).toBe("ended");
    expect(existsSync(join(folder, "returned"))).toBe(true);
  }, 60_000);

posixTest("never forced: the wait covers a program behind a wrapper", async () => {
  const wrapped = run("wrapper", unforced());
  await until(() => records(wrapped.folder).length === 2, "not ready");
  wrapped.driver.kill("SIGINT");
  expect((await wrapped.done).results[0]).toMatchObject({ outcome: "stopped", ending: "asked" });
  expect(existsSync(join(wrapped.folder, "tidied-child"))).toBe(true);
}, 30_000);

posixTest("never forced: no second try, also where untyped code asks for one", async () => {
  const failing = run("fail", unforced({ retry: true }));
  expect((await failing.done).results[0]).toMatchObject({ outcome: "failed", tries: 1 });
});
