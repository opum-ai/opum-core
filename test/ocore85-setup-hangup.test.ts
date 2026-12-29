import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// OCORE-85: the terminal is closed while an install runs. A real pseudo-terminal
// of Python's `pty`; the install is a stand-in program that ends by itself.

const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore85-hangup-")));

/** `runSetup` with stand-ins, and with process.stderr not asked for before setup asks. */
const HARNESS = `
const { writeFileSync, appendFileSync } = require("node:fs");
const { runSetup } = require("./setup/run.js");
const { startProgramAsync } = require("./launcher/start-program.js");
const dir = __dirname;
const installer = {
  detect: () => ({ ok: true, manager: "npm" }),
  globalRoot: () => "/g/lib/node_modules",
  versionInfo: () => ({ version: "1.0.2", deprecated: false }),
  installedVersion: () => null,
  detectPresence: () => null,
};
const deps = {
  installer,
  probe: {
    system: () => ({ platform: "linux", os: "Linux", arch: "x64", nodeVersion: "24.4.0", glibc: true, sudo: false, linuxIds: [] }),
    version: () => "2.51.0",
    onPath: () => true,
    writable: () => true,
    inProject: () => false,
    coreVersion: () => "1.0.2",
    wholeVersion: () => null,
    present: () => false,
    where: () => null,
  },
  agents: {},
  prepareInstall: (manager, args, watch) => () => {
    appendFileSync(dir + "/started", args[args.length - 1] + "\\n");
    return startProgramAsync(process.execPath, [dir + "/install.js"], { cwd: dir, neverForce: watch }, {});
  },
};
const io = {
  terminal: false,
  stdout: { write: (text) => process.stdout.write(text) },
  stderr: { write: (text) => process.stderr.write(text) },
};
runSetup(["--yes", "--no-agents"], io, deps).then((code) => {
  writeFileSync(dir + "/code", String(code));
  process.exitCode = code;
});
`;

const INSTALL = `
setTimeout(() => require("node:fs").writeFileSync(__dirname + "/finished", ""), 1500);
`;

/** Runs the harness with its own terminal and closes it once the install has started. */
const TERMINAL = `
import os, pty, signal, sys, time
node, dir = sys.argv[1], sys.argv[2]
pid, fd = pty.fork()
if pid == 0:
    os.execv(node, ["node", dir + "/harness.js"])
last = time.time() + 15
while not os.path.exists(dir + "/started") and time.time() < last:
    time.sleep(0.02)
time.sleep(0.3)
os.close(fd)
status, last = None, time.time() + 15
while status is None and time.time() < last:
    done, raw = os.waitpid(pid, os.WNOHANG)
    if done:
        status = os.waitstatus_to_exitcode(raw)
    time.sleep(0.02)
if status is None:
    os.kill(pid, signal.SIGKILL)
print("hung" if status is None else status)
`;

const posix = process.platform !== "win32";

beforeAll(() => {
  if (!posix) return;
  const root = join(__dirname, "..");
  const built = spawnSync(
    "node",
    [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.build.json"), "--outDir", base],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(built.stdout + built.stderr);
  writeFileSync(join(base, "harness.js"), HARNESS);
  writeFileSync(join(base, "install.js"), INSTALL);
  writeFileSync(join(base, "terminal.py"), TERMINAL);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test.skipIf(!posix)(
  "a terminal closed during an install: the install ends by itself, nothing more starts, exit 130",
  () => {
    const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    const done = spawnSync("python3", [join(base, "terminal.py"), node, base], { encoding: "utf8", timeout: 60_000 });
    expect([done.stdout.trim(), done.stderr]).toEqual(["130", ""]);
    expect(readFileSync(join(base, "code"), "utf8")).toBe("130");
    expect(readFileSync(join(base, "started"), "utf8")).toBe("@opum-ai/tasks@1.0.2\n");
    expect(existsSync(join(base, "finished"))).toBe(true);
  },
  90_000,
);
