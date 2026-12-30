/**
 * OCORE-95: `opum update` has its own help and takes no other argument, and the
 * shared words are as ruled. The bin test runs the real bin/opum.cjs with a
 * made-up npm that writes down every call; the force test starts real children
 * with a stand-in npm and reads what it got.
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { runUpdate, type CliIo, type LauncherDeps } from "../src/cli.js";
import { realInstallerDeps, type InstallerDeps, type WaitingDeps } from "../src/installer/install.js";
import { realSetupDeps } from "../src/setup/run.js";
import * as t from "../src/setup/texts.js";

const root = realpathSync(join(__dirname, ".."));
const bin = join(root, "bin", "opum.cjs");
// The bin loads dist/, and CI runs `bun test` before the build.
if (!existsSync(join(root, "dist", "cli.js"))) {
  const built = spawnSync("node", [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: root, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the build for this file failed:\n${built.stdout}${built.stderr}`);
}

const base = mkdtempSync(join(realpathSync.native(tmpdir()), "ocore95-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// ---- the words both parts share ---------------------------------------------

test("another opum first: the ruled words, word for word", () => {
  expect(t.otherOpumFirst("1.0.3", "/old/bin/opum", "/g/bin")).toBe(
    "Opum Core 1.0.3 is installed, but this computer still finds another opum first:\n" +
      "  /old/bin/opum\n" +
      "If that is an old Opum, remove it. If it is another program, put this folder before its folder in PATH:\n" +
      "  /g/bin\n",
  );
});

test("the PATH line: double quotes as before; single quotes when the folder's name has a metacharacter", () => {
  const line = (folder: string) => t.notOnPath(folder, "darwin").split("\n")[1];
  expect(line("/Users/sam/.npm-global/bin")).toBe('  export PATH="/Users/sam/.npm-global/bin:$PATH"');
  expect(line("/a'b")).toBe('  export PATH="/a\'b:$PATH"'); // a ' alone keeps the plain line
  expect(line('/a$b\'c\\d')).toBe('  export PATH=\'/a$b\'\\\'\'c\\d\':"$PATH"');
  expect(line('/a`b')).toBe('  export PATH=\'/a`b\':"$PATH"');
  expect(line('/a"b')).toBe('  export PATH=\'/a"b\':"$PATH"');
  expect(t.notOnPath("C:\\Users\\sam\\npm-global", "win32")).toBe(
    "Add this folder to Path in the Windows settings: C:\\Users\\sam\\npm-global\n",
  );
});

// ---- update's own arguments, through the real bin ----------------------------

const path = join(base, "path");
mkdirSync(path);
const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
writeFileSync(join(path, "node"), `#!/bin/sh\nexec "${node}" "$@"\n`);
chmodSync(join(path, "node"), 0o755);
/** The made-up npm writes down every call; the tests expect none. */
const calls = join(base, "calls");
writeFileSync(join(path, "npm"), `#!/bin/sh\necho "$@" >> ${calls}\n`);
chmodSync(join(path, "npm"), 0o755);

function opum(args: readonly string[]) {
  const home = mkdtempSync(join(base, "home-"));
  rmSync(calls, { force: true });
  const env = {
    PATH: path,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: base,
    npm_config_prefix: join(home, "prefix"),
    npm_config_cache: join(home, "cache"),
    npm_config_userconfig: join(home, "npmrc"),
    npm_config_update_notifier: "false",
  };
  writeFileSync(join(home, "npmrc"), "");
  return spawnSync(node, [bin, ...args], { env, cwd: home, encoding: "utf8", timeout: 60_000 });
}

test("update --help and update --dry-run answer by themselves: the npm on PATH is never asked", () => {
  const help = opum(["update", "--help"]);
  expect([help.status, help.stdout, help.stderr]).toEqual([
    0,
    "Usage: opum update\n\nMoves each installed product to its latest version. It doesn't update Opum Core itself;\nit names the command for that when a newer Core is out.\n",
    "",
  ]);
  const refused = opum(["update", "--dry-run"]);
  expect([refused.status, refused.stdout, refused.stderr]).toEqual([
    2,
    "",
    "opum: opum update takes no arguments.\nopum: usage: opum update\n",
  ]);
  const add = opum(["add", "--help"]);
  expect([add.status, add.stdout, add.stderr]).toEqual([
    0,
    "Usage: opum add <module>\n\nInstalls a module. The modules: context, tasks, tracker\n",
    "",
  ]);
  const short = opum(["setup", "-h"]);
  expect([short.status, short.stdout]).toEqual([0, t.HELP]);
  expect(existsSync(calls)).toBe(false);
});

// ---- runUpdate answers the arguments before anything starts ------------------

function memoryIo(): CliIo & { out: string; err: string } {
  const io = {
    out: "",
    err: "",
    stdout: { write: (chunk: string) => void (io.out += chunk) },
    stderr: { write: (chunk: string) => void (io.err += chunk) },
  };
  return io;
}

const launcher: LauncherDeps = {
  resolve: () => null,
  detect: () => null,
  list: () => [],
  run: () => ({ status: 0, signal: null }),
  rethrowSignal: () => 1,
};

test("runUpdate answers its arguments and starts nothing for them", async () => {
  const never: InstallerDeps & WaitingDeps = {
    detect: () => {
      throw new Error("update with arguments must not start anything");
    },
    globalRoot: () => null,
    run: () => {
      throw new Error("update with arguments must not start anything");
    },
    prepare: () => {
      throw new Error("update with arguments must not start anything");
    },
    answers: () => {
      throw new Error("update with arguments must not start anything");
    },
    versionInfo: () => {
      throw new Error("update with arguments must not start anything");
    },
    installedVersion: () => null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
    platform: "linux",
  };
  const help = memoryIo();
  expect(await runUpdate(["--help"], help, launcher, never, () => false)).toBe(0);
  expect([help.out, help.err]).toEqual([
    "Usage: opum update\n\nMoves each installed product to its latest version. It doesn't update Opum Core itself;\nit names the command for that when a newer Core is out.\n",
    "",
  ]);
  const refused = memoryIo();
  expect(await runUpdate(["--dry-run"], refused, launcher, never, () => false)).toBe(2);
  expect([refused.out, refused.err]).toEqual([
    "",
    "opum: opum update takes no arguments.\nopum: usage: opum update\n",
  ]);
});

// ---- npm never gets force ----------------------------------------------------

const posixTest = test.skipIf(process.platform === "win32");

posixTest("npm gets npm_config_force=false for every install Core starts, whatever is set", async () => {
  const home = join(base, "force");
  const binDir = join(base, "force-bin");
  mkdirSync(home);
  mkdirSync(binDir);
  const said = join(base, "force-said");
  // The stand-in also says when the other spelling is there at all: npm reads
  // NPM_CONFIG_FORCE too, and a person's "true" there must not overwrite ours.
  writeFileSync(join(binDir, "npm"), `#!/bin/sh\necho "$npm_config_force" >> ${said}\n[ -z "\${NPM_CONFIG_FORCE+x}" ] || echo "npm got NPM_CONFIG_FORCE" >> ${said}\n`);
  chmodSync(join(binDir, "npm"), 0o755);
  writeFileSync(join(binDir, "bun"), `#!/bin/sh\necho "bun sees $npm_config_force" >> ${said}\n`);
  chmodSync(join(binDir, "bun"), 0o755);
  const env = { packageRoot: base, path: [binDir, "/bin"].join(delimiter), startFolder: base, home };
  const saved = process.env.npm_config_force;
  const savedUpper = process.env.NPM_CONFIG_FORCE;
  process.env.npm_config_force = "true"; // the person's setting must not win
  process.env.NPM_CONFIG_FORCE = "true"; // nor the other spelling of it
  try {
    const setup = await realSetupDeps(base, env).prepareInstall("npm", ["install", "-g", "x@1.0.0"], {})();
    expect(setup).toMatchObject({ outcome: "done" });
    const update = await realInstallerDeps({ packageRoot: base, path: env.path, platform: process.platform }).prepare("npm", ["install", "-g", "x@1.0.0"], {})();
    expect(update).toMatchObject({ outcome: "done" });
    expect(realInstallerDeps({ packageRoot: base, path: env.path, platform: process.platform }).run("npm", ["install", "-g", "x@1.0.0"]).status).toBe(0);
    // A bun install gets no npm variable: Bun's own --force stays.
    expect(realInstallerDeps({ packageRoot: base, path: env.path, platform: process.platform }).run("bun", ["add", "-g", "x@1.0.0"]).status).toBe(0);
  } finally {
    if (saved === undefined) delete process.env.npm_config_force;
    else process.env.npm_config_force = saved;
    if (savedUpper === undefined) delete process.env.NPM_CONFIG_FORCE;
    else process.env.NPM_CONFIG_FORCE = savedUpper;
  }
  // npm got "false" over the person's "true", and no NPM_CONFIG_FORCE at all;
  // a bun install is left as it is.
  expect(readFileSync(said, "utf8").trim().split("\n")).toEqual(["false", "false", "false", "bun sees true"]);
});
