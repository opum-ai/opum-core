import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";

// OCORE-92: `opum update` waits for npm after Ctrl-C. The installs are real
// programs started by startProgramAsync. A test can't type Ctrl-C into a
// Windows console, so there the signal is raised inside Core's own process.

const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore92-")));
const repository = join(__dirname, "..");
const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
const posix = process.platform !== "win32";

/** `updateAllWaiting` with two pairs to update, and the presses the spec asks for. */
const HARNESS = `
const { existsSync, writeFileSync, appendFileSync, unlinkSync } = require("node:fs");
const { updateAllWaiting } = require("./installer/install.js");
const { startProgramAsync } = require("./launcher/start-program.js");
const spec = JSON.parse(process.argv[2]);
const up = __dirname + "/up";
let out = "";
const write = (text) => (out += text);
const sink = { stdout: { write }, stderr: { write } };
let installedRan = false;
const deps = {
  platform: spec.platform,
  detect: () => ({ ok: true, manager: spec.manager }),
  installedVersion: (_manager, name) => {
    if (name === "@opum-ai/core" || (spec.gone ?? []).includes(name)) return null;
    if (installedRan && (spec.vanish ?? []).includes(name)) return null;
    return spec.installed ?? "1.0.0";
  },
  globalRoot: () => spec.root ?? null,
  versionInfo: () => ({ version: "1.0.2", deprecated: false }),
  prepare: (_manager, args, watch) => async () => {
    appendFileSync(__dirname + "/started", args.join(" ") + "\\n");
    const result = await startProgramAsync(process.execPath, [__dirname + "/install.js", spec.mode], { cwd: __dirname, neverForce: watch }, {});
    installedRan = true;
    return result;
  },
  answers: () => spec.whole,
};
const press = () => (process.platform === "win32" ? process.emit("SIGINT", "SIGINT") : process.kill(process.pid, "SIGINT"));
let pressed = 0;
const timer = setInterval(() => {
  if (!spec.presses || !existsSync(up)) return;
  clearInterval(timer);
  press();
  pressed = 1;
  if (spec.presses === 2) setTimeout(press, 1500);
}, 20);
updateAllWaiting(sink, deps).then((code) => {
  clearInterval(timer);
  console.log(JSON.stringify({ code, out, finished: existsSync(__dirname + "/finished") }));
});
`;

/** `tidy` goes on past every ask and ends by itself; `stuck` never does. */
const INSTALL = `
const { writeFileSync } = require("node:fs");
const mode = process.argv[2];
if (mode === "tidy" || mode === "stuck") for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
writeFileSync(__dirname + "/up", "");
if (mode === "stuck") setTimeout(() => {}, 60000);
else if (mode === "tidy") setTimeout(() => writeFileSync(__dirname + "/finished", ""), 2000);
else process.exitCode = mode === "fail" ? 3 : 0;
`;

beforeAll(() => {
  const tsc = join(repository, "node_modules", "typescript", "bin", "tsc");
  const built = spawnSync(node, [tsc, "-p", join(repository, "tsconfig.build.json"), "--outDir", base], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stdout + built.stderr);
  writeFileSync(join(base, "harness.js"), HARNESS);
  writeFileSync(join(base, "install.js"), INSTALL);
}, 60_000);

afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function update(mode: string, presses: number, more: object = {}) {
  for (const file of ["up", "finished", "started"]) rmSync(join(base, file), { force: true });
  const defaultRoot = join(base, "default-global", "lib", "node_modules");
  mkdirSync(defaultRoot, { recursive: true });
  const spec = { mode, presses, manager: "npm", platform: "linux", whole: true, root: defaultRoot, ...more };
  const done = spawnSync(node, [join(base, "harness.js"), JSON.stringify(spec)], { encoding: "utf8", timeout: 40_000 });
  expect(done.stderr).toBe("");
  const started = readFileSync(join(base, "started"), "utf8").trim().split("\n");
  return { ...(JSON.parse(done.stdout) as { code: number; out: string; finished: boolean }), started };
}

test("a product whose folder is there and empty is installed again; one without a folder isn't", () => {
  const root = join(base, "global");
  mkdirSync(join(root, "@opum-ai", "context"), { recursive: true });
  const gone = ["@opum-ai/context", "@opum-ai/tracker"];
  expect(update("tidy", 0, { root, gone }).started.join("\n")).toContain("@opum-ai/context@1.0.2");
  expect(update("tidy", 0, { root, gone }).started.join("\n")).not.toContain("tracker");
  expect(update("tidy", 0, { gone }).started.join("\n")).not.toContain("tracker");
}, 40_000);

const WAIT = "Waiting for npm to finish cleanly. This can take a few minutes. Press Ctrl-C again to stop at once.\n";
const NOT_TRIED = "Opum Tracker was not tried, because the update before it failed.\n";
const GO_ON = "To go on, run: opum update\n";

test("one press: the install ends by itself, nothing new starts, exit 130", () => {
  const got = update("tidy", 1);
  expect([got.code, got.finished, got.started.length]).toEqual([130, true, 1]);
  expect(got.out).toBe(`\n${WAIT}Stopped.\n${GO_ON}`);
}, 60_000);

test("two presses: it ends at once, and the last lines name what may not start and the repair", () => {
  const got = update("stuck", 2, { whole: false });
  expect([got.code, got.started.length]).toEqual([130, 1]);
  const repair = "  npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2 @opum-ai/tasks@1.0.2\n";
  const broken = (name: string) => `${name} may not start now. To repair it, run:\n${repair}`;
  expect(got.out).toBe(`\n${WAIT}Stopped.\n${broken("Opum Context")}${broken("Opum Tasks")}${GO_ON}`);
}, 60_000);

test("on Windows the window is to stay open and the repair names npm.cmd; Bun is named as Bun", () => {
  const windows = update("tidy", 1, { platform: "win32", whole: false });
  expect(windows.out).toStartWith(`\n${WAIT.replace("Press", "Keep this window open. Press")}`);
  expect(windows.out).toContain("  npm.cmd install -g --no-force --ignore-scripts @opum-ai/context@1.0.2");
  const bun = update("tidy", 1, { manager: "bun", whole: false });
  expect(bun.out).toStartWith(`\n${WAIT.replace("npm", "Bun")}`);
  expect(bun.out).toContain("  bun add -g --force --ignore-scripts @opum-ai/context@1.0.2");
}, 90_000);

test("a manager that ends with an error and leaves a command silent: the repair is named too", () => {
  const got = update("fail", 0, { whole: false });
  expect(got.code).not.toBe(0);
  expect(got.out).toContain("To try again:\n    opum update\n");
  expect(got.out).toContain("Opum Context may not start now. To repair it, run:\n");
}, 90_000);

test("without a press both pairs are installed, and a failure reads as before", () => {
  const ok = update("ok", 0, { installed: "1.0.2" });
  expect([ok.code, ok.out]).toEqual([0, ""]);
  expect(ok.started.map((line) => line.endsWith("--fetch-timeout=120000 --fetch-retries=1"))).toEqual([true, true]);
  const failed = update("fail", 0);
  expect([failed.code, failed.started.length]).toEqual([3, 1]);
  expect(failed.out).toBe(`opum: Opum Context and Opum Tasks: npm ended with an error. To try again:\n    opum update\n${NOT_TRIED}`);
}, 90_000);

test("npm ends with 0 and a command doesn't answer: the product is named, nothing more starts", () => {
  const got = update("ok", 0, { whole: false, installed: "1.0.2" });
  expect([got.code, got.started.length]).toEqual([1, 1]);
  const repair = "  npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2 @opum-ai/tasks@1.0.2\n";
  const broken = (name: string) => `${name} may not start now. To repair it, run:\n${repair}`;
  expect(got.out).toBe(`${NOT_TRIED}${broken("Opum Context")}${broken("Opum Tasks")}${GO_ON}`);
  expect(update("ok", 0, { whole: false, installed: "1.0.2", manager: "bun" }).out).toContain("  bun add -g --force --ignore-scripts @opum-ai/context@1.0.2");
}, 90_000);

// OCORE-95: after an install npm calls done, the installed version must be the
// one update asked for; another one, or none, stops the update with exit 1.
test("npm ends with 0 and the installed version is another one: named, exit 1, nothing more starts", () => {
  const got = update("ok", 0, { installed: "1.0.0" });
  expect([got.code, got.started.length]).toEqual([1, 1]);
  const repair = "  npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2 @opum-ai/tasks@1.0.2\n";
  const still = (name: string) => `${name} is still 1.0.0, not 1.0.2. To repair it, run:\n${repair}`;
  expect(got.out).toBe(`${NOT_TRIED}${still("Opum Context")}${still("Opum Tasks")}${GO_ON}`);
}, 90_000);

test("npm ends with 0 and no version is there any more: the same, with 'missing'", () => {
  const got = update("ok", 0, { installed: "1.0.2", vanish: ["@opum-ai/context", "@opum-ai/tasks"] });
  expect([got.code, got.started.length]).toEqual([1, 1]);
  const repair = "  npm install -g --no-force --ignore-scripts @opum-ai/context@1.0.2 @opum-ai/tasks@1.0.2\n";
  const still = (name: string) => `${name} is still missing, not 1.0.2. To repair it, run:\n${repair}`;
  expect(got.out).toBe(`${NOT_TRIED}${still("Opum Context")}${still("Opum Tasks")}${GO_ON}`);
}, 90_000);

// The real npm and a local registry, on every system: a product whose launcher
// finds no program for this platform, though npm says it installed it.
test.each([
  ["answers", 'console.log("1.0.1")', 0],
  ["has no program for this platform", 'require("@opum-ai/tracker-no-such-platform")', 1],
] as const)("opum update with the real npm, where the new product %s", async (_, launcher, code) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ocore92-real-")));
  const windows = !posix;
  const npm = windows ? [node, join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js")] : [Bun.which("npm")!];
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|npm_config_.*)$/i.test(key)));
  const prefix = join(home, "prefix");
  const system = windows ? [join(process.env.SystemRoot!, "System32")] : ["/usr/bin", "/bin"];
  let tarball = Buffer.alloc(0);
  const server = createServer((request, response) => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const name = decodeURIComponent(request.url!.slice(1).split("?")[0]!);
    if (name.endsWith(".tgz")) return void response.end(tarball);
    const version = name.endsWith("core") ? "1.0.3" : "1.0.1";
    const dist = { tarball: `${url}/t.tgz`, shasum: createHash("sha1").update(tarball).digest("hex") };
    const versions = { [version]: { name, version, bin: { "opum-tracker": "cli.js" }, dist } };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ name, "dist-tags": { latest: version }, versions }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      // A stand-in Bun comes first: without one Tracker is judged by its files alone.
      PATH: [join(home, "tools"), dirname(node), dirname(npm[0]!), ...system].join(delimiter),
      npm_config_prefix: prefix,
      npm_config_cache: join(home, "cache"),
      npm_config_userconfig: join(home, "npmrc"),
      npm_config_registry: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
      npm_config_update_notifier: "false",
    };
    writeFileSync(join(home, "npmrc"), "");
    mkdirSync(join(home, "tools"));
    const bun = join(home, "tools", windows ? "bun.cmd" : "bun");
    writeFileSync(bun, windows ? "@echo 1.3.14\r\n" : "#!/bin/sh\necho 1.3.14\n", { mode: 0o755 });
    const run = (file: string, args: string[], cwd = home) =>
      new Promise<{ status: number | null; out: string }>((resolve) => {
        const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (out += chunk));
        child.on("close", (status) => resolve({ status, out }));
      });
    // Before anything is installed: npm's global folder is the temporary one.
    const root = (await run(npm[0]!, [...npm.slice(1), "root", "-g"])).out.trim();
    console.log(`npm ${npm.at(-1)}, global folder ${root}`);
    expect(root.startsWith(prefix + sep)).toBe(true);

    const source = join(home, "source");
    mkdirSync(source);
    writeFileSync(join(source, "package.json"), JSON.stringify({ name: "@opum-ai/tracker", version: "1.0.1", bin: { "opum-tracker": "cli.js" } }));
    writeFileSync(join(source, "cli.js"), `#!/usr/bin/env node\n${launcher};\n`);
    expect((await run(npm[0]!, [...npm.slice(1), "pack"], source)).status).toBe(0);
    tarball = readFileSync(join(source, "opum-ai-tracker-1.0.1.tgz"));

    const tracker = join(root, "@opum-ai", "tracker");
    const core = join(root, "@opum-ai", "core");
    mkdirSync(tracker, { recursive: true });
    writeFileSync(join(tracker, "package.json"), JSON.stringify({ name: "@opum-ai/tracker", version: "1.0.0" }));
    cpSync(join(repository, "bin"), join(core, "bin"), { recursive: true });
    cpSync(base, join(core, "dist"), { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@opum-ai/core", version: "1.0.3" }));
    const got = await run(node, [join(core, "bin", "opum.cjs"), "update"]);
    expect([got.status, got.out.includes("Opum Tracker may not start now.")]).toEqual([code, code === 1]);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);

// The command itself, with the real npm: its global folder, home, cache and
// config all in a temporary folder, and a download that stalls.
test.skipIf(!posix)("opum update with a stalled download: the first press waits, the second ends it", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ocore92-npm-")));
  let stalled = () => {};
  const download = new Promise<void>((resolve) => (stalled = resolve));
  const server = createServer((request, response) => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const name = decodeURIComponent(request.url!.slice(1).split("?")[0]!);
    if (name.endsWith(".tgz")) {
      response.writeHead(200, { "content-length": "100000" }).write("x");
      return stalled();
    }
    const version = name.endsWith("core") ? "1.0.3" : "1.0.1";
    const versions = { [version]: { name, version, dist: { tarball: `${url}/t.tgz`, shasum: "0".repeat(40) } } };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ name, "dist-tags": { latest: version }, versions }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const prefix = join(home, "prefix");
    const scope = join(prefix, "lib", "node_modules", "@opum-ai");
    const core = join(scope, "core");
    mkdirSync(join(scope, "tracker", "bin"), { recursive: true });
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeFileSync(join(scope, "tracker", "package.json"), JSON.stringify({ name: "@opum-ai/tracker", version: "1.0.0", bin: { "opum-tracker": "bin/t.js" } }));
    writeFileSync(join(scope, "tracker", "bin", "t.js"), '#!/usr/bin/env node\nconsole.log("1.0.0");\n', { mode: 0o755 });
    symlinkSync(join(scope, "tracker", "bin", "t.js"), join(prefix, "bin", "opum-tracker"));
    cpSync(join(repository, "bin"), join(core, "bin"), { recursive: true });
    cpSync(base, join(core, "dist"), { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@opum-ai/core", version: "1.0.3" }));
    writeFileSync(join(home, "npmrc"), "");
    const npm = Bun.which("npm")!;
    const env = {
      HOME: home,
      PATH: [dirname(npm), dirname(node), "/usr/bin", "/bin"].join(delimiter),
      npm_config_prefix: prefix,
      npm_config_cache: join(home, "cache"),
      npm_config_userconfig: join(home, "npmrc"),
      npm_config_registry: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
      npm_config_update_notifier: "false",
    };
    const root = spawnSync(npm, ["root", "-g"], { env, cwd: home, encoding: "utf8" }).stdout.trim();
    console.log(`npm ${npm}, global folder ${root}`);
    expect(root.startsWith(home + sep)).toBe(true);
    const child = spawn(node, [join(core, "bin", "opum.cjs"), "update"], { env, cwd: home, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
    await download;
    await Bun.sleep(500);
    child.kill("SIGINT");
    await Bun.sleep(1500);
    expect([child.exitCode, out]).toEqual([null, `\n${WAIT}`]);
    child.kill("SIGINT");
    expect(await ended).toBe(130);
    expect(out).toContain("Stopped.\n");
    expect(out).toEndWith(GO_ON);
    // A product named as one that may not start is one whose command is gone.
    expect(existsSync(join(scope, "tracker", "bin", "t.js"))).toBe(!out.includes("Opum Tracker may not start now."));
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
