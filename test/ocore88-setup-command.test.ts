/** OCORE-88: `opum setup` through the real bin, in a child process with nothing of this machine's. */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { main } from "../src/cli.js";
import { HELP, NO_TERMINAL, NOT_FROM_MAIN, unknownOption } from "../src/setup/texts.js";

const root = realpathSync(join(__dirname, ".."));
const bin = join(root, "bin", "opum.cjs");
// The bin loads dist/, and CI runs `bun test` before the build.
if (!existsSync(join(root, "dist", "cli.js"))) {
  const built = spawnSync("node", [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: root, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the build for this file failed:\n${built.stdout}${built.stderr}`);
}
const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-setup-command-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const found = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
const posixTest = test.skipIf(process.platform === "win32");
// The only program on PATH: node, by a script, since the fixture guard allows no link out.
const path = join(base, "path");
mkdirSync(path);
writeFileSync(join(path, "node"), `#!/bin/sh\nexec "${found}" "$@"\n`);
chmodSync(join(path, "node"), 0o755);

/** A PATH with node only, an own home, npm prefix and cache, and nothing else inherited. */
function world(): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(base, "home-"));
  return {
    PATH: path, HOME: home, USERPROFILE: home, TMPDIR: base,
    npm_config_prefix: join(home, "prefix"), npm_config_cache: join(home, "cache"),
    GIT_SSH_COMMAND: "false", GIT_CONFIG_GLOBAL: "/dev/null",
    ...(process.env["SystemRoot"] !== undefined && { SystemRoot: process.env["SystemRoot"] }),
  };
}

function opum(args: readonly string[], node: readonly string[] = []) {
  const env = world();
  return spawnSync(found, [...node, bin, ...args], { env, cwd: env["HOME"], encoding: "utf8", input: "", timeout: 60_000 });
}

test("setup --help prints the help and ends with 0", () => {
  const run = opum(["setup", "--help"]);
  expect([run.status, run.stdout, run.stderr]).toEqual([0, HELP, ""]);
});

test("a wrong option and a missing terminal end with 2 and say why on stderr only", () => {
  const wrong = opum(["setup", "--nonsense"]);
  expect([wrong.status, wrong.stdout, wrong.stderr]).toEqual([2, "", unknownOption("--nonsense")]);
  const piped = opum(["setup"]);
  expect([piped.status, piped.stderr]).toEqual([2, NO_TERMINAL]);
});

/** node arguments that run `code` in the child before the bin. */
function before(code: string): string[] {
  const file = join(mkdtempSync(join(base, "preload-")), "preload.cjs");
  writeFileSync(file, `${code}\n`);
  return ["--require", file];
}

test("setup asks only when stdin and stdout are both terminals", () => {
  for (const stream of ["stdin", "stdout"]) {
    const run = opum(["setup"], before(`process.${stream}.isTTY = true;`));
    expect([stream, run.status, run.stdout, run.stderr]).toEqual([stream, 2, "", NO_TERMINAL]);
  }
});

test("a setup that fails says why and ends with 1", () => {
  const run = opum(["setup"], before(`const at = require.resolve(${JSON.stringify(join(root, "dist", "setup", "run.js"))});
require(at);
require.cache[at].exports = { runSetup: () => Promise.reject(new Error("boom")), realSetupDeps: () => ({}) };`));
  expect([run.status, run.stdout, run.stderr]).toEqual([1, "", "opum: boom\n"]);
});

test("the usage names setup exactly once", () => {
  const run = opum(["--help"]);
  expect(run.stdout.split("  setup            Install products, agent plugins and skills\n")).toHaveLength(2);
  expect(run.stdout.match(/^ {2}setup\b/gm)).toHaveLength(1);
});

test("other commands answer as before and load nothing of setup's run", () => {
  const notes = join(base, "loaded");
  const preload = join(base, "preload.cjs");
  writeFileSync(preload, `process.on("exit", () => require("node:fs").writeFileSync(${JSON.stringify(notes)}, Object.keys(require.cache).join("\\n")));\n`);
  const run = join("dist", "setup", "run.js");
  const loaded = (args: readonly string[]) => {
    const result = opum(args, ["--require", preload]);
    const files = readFileSync(notes, "utf8");
    expect(files).toContain(`${sep}dist${sep}cli.js`);
    return { result, setup: files.includes(run) };
  };
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  expect([loaded(["--version"]).result.stdout, loaded(["--version"]).setup]).toEqual([`${version}\n`, false]);
  const list = loaded(["list"]);
  // No npm on this PATH: list says so, as it did before setup was there.
  expect([list.result.status, list.result.stderr, list.setup]).toEqual([process.platform === "win32" ? list.result.status : 6, process.platform === "win32" ? list.result.stderr : "opum: could not read the installed modules: npm is not on PATH\n", false]);
  const unknown = loaded(["nothing-of-that-name"]);
  expect([unknown.result.status, unknown.setup]).toEqual([1, false]);
  expect(unknown.result.stderr).toContain("no module 'nothing-of-that-name'");
  // The control: setup itself does load it.
  expect(loaded(["setup", "--help"]).setup).toBe(true);
});

posixTest("in a folder that is gone setup says so, and its help still works", () => {
  const gone = (args: string) => {
    const env = world();
    const folder = mkdtempSync(join(base, "gone-"));
    const run = spawnSync("/bin/sh", ["-c", `cd "$1" && /bin/rmdir "$1" && exec node "$2" ${args}`, "sh", folder, bin], { env, encoding: "utf8", timeout: 60_000 });
    expect(existsSync(folder)).toBe(false);
    return run;
  };
  const setup = gone("setup --yes");
  expect([setup.status, setup.stdout]).toEqual([1, ""]);
  // The shell may add its own line about the folder.
  expect(setup.stderr).toContain("opum: The current folder no longer exists. Change to another folder and try again.\n");
  expect([gone("setup --help").status, gone("setup --help").stdout]).toEqual([0, HELP]);
});

test("main() still refuses setup", () => {
  let said = "";
  const io = { stdout: { write: () => {} }, stderr: { write: (text: string) => void (said += text) } };
  expect([main(["setup"], io), said]).toEqual([2, NOT_FROM_MAIN]);
});
