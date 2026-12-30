// The checks of installer-check.yml: real installs with the real agents, each in
// its own made-up computer (home, npm global folder and cache).
//
//   node run.mjs --source pack|npm|tag --claude <bin folder> --codex <bin folder>
//                [--core <tarball>] [--npm <bin folder>] [--node <bin folder>] [--bun <bin folder>]
//                [--only a,b] [--keep]
//
// Every check prints what it compared. Each scenario must run its expected
// number of checks, and one that runs fewer is a failure. The last line names
// the source, the Core version, the commit, and where the script came from.
// The made-up computers are removed at the end; --keep leaves them for the logs.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { coreVersionAgrees, expectedChecks, isReleased, mainSkillLoaded, plainCommandRefused, pluginState, productVersionAgrees, ranAsExpected, skillFiles } from "./judge.mjs";

const WINDOWS = process.platform === "win32";
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const value = (flag, other) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : other);
const source = value("--source", "pack");
if (!["pack", "npm", "tag"].includes(source)) {
  console.error(`--source is pack, npm or tag, not ${source}`);
  process.exit(2);
}
const AGENTS = { claude: value("--claude"), codex: value("--codex") };
const BUN = value("--bun");
const PRODUCTS = "tasks,context";
const NAMES = { tasks: "Tasks", context: "Context", tracker: "Tracker" };
const SHELLS = WINDOWS ? ["powershell", "pwsh"] : process.platform === "darwin" ? ["sh", "zsh"] : ["sh"];
const PUBLIC = "https://registry.npmjs.org/";
/** The first releases people may still have, for the update. */
const OLDEST = { core: "1.0.0", context: "1.0.0", tasks: "1.0.0", tracker: "1.0.0" };

// What this run tests, for its last line: the commit under test, its Core
// version (the packed one for source pack; the checkout is the published one
// for the other two), and where the script came from.
const COMMIT = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim() || "unknown";
const CORE_UNDER = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
const TAG_URL = `https://raw.githubusercontent.com/opum-ai/opum-core/refs/tags/v${CORE_UNDER}/install`;
const SCRIPT_FROM = { npm: "opum.ai", tag: TAG_URL, pack: "the local server" }[source];
/** What was approved for the release, for source tag; a new release brings its own three. */
const RELEASED = {
  "1.0.3": {
    "install.sh": "c1d931b45b68e2a8aa024a08471ae63669c26eb19988ada82ffa1f1375085b16",
    "install.ps1": "7d713103bb5f6f745aea89c2a91d2565cc706907b331d314d29a1eb6702fbc15",
    integrity: "sha512-ToeKE21XzgXnOptttZERGjcpj8gSXVacno/mYOkFmHjZWXcDkw+NFMcSAF1KxIqgKSG1G4GNZfUODRm2kZwU7Q==",
  },
};

// The newest agents are what their vendors published that day, so a run says
// which they were in its first line, and again where it fails.
function agentVersion(folder, name) {
  const file = join(folder ?? "", WINDOWS ? "" : join("..", "lib"), "node_modules", name, "package.json");
  return folder && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).version : "unknown";
}
const VERSIONS = `Claude Code ${agentVersion(AGENTS.claude, "@anthropic-ai/claude-code")}, ` +
  `Codex ${agentVersion(AGENTS.codex, "@openai/codex")}, Node ${process.versions.node}`;
console.log(VERSIONS);

let failures = 0;
let checks = 0;
let probes = 0;
function report(ok, what, compared, shown = "") {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}: ${compared}`);
  if (!ok && shown) console.log(shown.slice(-4000));
}
const same = (what, got, expected, shown) => report(got === expected, what, `got ${got}, expected ${expected}`, shown);
const holds = (what, text, part) =>
  report(text.includes(part), what, `looked for "${part}" in ${text.length} characters`, text);

// ---- the programs of this run (own process groups, ended on INT, TERM, HUP) --

/** The made-up computers, removed at the end unless --keep says otherwise. */
const worlds = [];
/** Every long-running program of this run, ended as a whole when a signal comes. */
const running = new Set();
const KEEP = process.argv.includes("--keep");
/** The registry of this run; assigned below, before any signal can arrive. */
let served = null;

function removeWorlds() {
  const left = worlds.splice(0);
  if (KEEP) return;
  for (const folder of left) {
    // Windows keeps a file busy for a moment after its program has ended. A folder left behind is no failure.
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      console.log(`removed ${folder}`);
    } catch (error) {
      console.log(`could not remove ${folder}: ${error.message}`);
    }
  }
}
/** A stop that still leaves the made-up computers clean. */
function stopNow(code) {
  removeWorlds();
  process.exit(code);
}
function endGroup(child) {
  if (WINDOWS) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
function termGroup(child) {
  if (WINDOWS) spawnSync("taskkill", ["/PID", String(child.pid), "/T"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}
function tracked(child, term, kill) {
  const entry = { term, kill };
  const stop = () => running.delete(entry);
  child.once("close", stop);
  child.once("error", stop);
  running.add(entry);
  return child;
}
let stopped = false;
async function stopEverything(code) {
  if (stopped) return;
  stopped = true;
  const left = [...running];
  for (const entry of left) entry.term?.();
  served?.kill("SIGTERM");
  await new Promise((later) => setTimeout(later, 300));
  for (const entry of left) entry.kill?.();
  removeWorlds();
  process.exit(code);
}
process.on("SIGINT", () => void stopEverything(130));
process.on("SIGTERM", () => void stopEverything(143));
process.on("SIGHUP", () => void stopEverything(129));

/**
 * An empty home doesn't keep ssh from a real key, and Claude Code runs ssh by
 * itself. This one records who called it with what, and always fails.
 */
function standIn(base) {
  const folder = join(base, "no-ssh");
  mkdirSync(folder, { recursive: true });
  const log = join(folder, "calls");
  // Git on Windows starts its ssh command with its own shell.
  const shell = join(folder, WINDOWS ? "git-ssh" : "ssh");
  const script = [
    "#!/bin/sh",
    `printf '%s\t%s\n' "$(ps -o command= -p $PPID 2>/dev/null | tr '\t\n' '  ')" "$*" >> '${log.replaceAll("\\", "/")}'`,
    "exit 1",
  ];
  writeFileSync(shell, `${script.join("\n")}\n`, { mode: 0o755 });
  const onPath = WINDOWS ? join(folder, "ssh.cmd") : shell;
  if (WINDOWS) writeFileSync(onPath, `@>>"${log}" echo unknown\t%*\r\n@exit /b 1\r\n`);
  return { log, onPath, forGit: shell.replaceAll("\\", "/") };
}

// A plain `ssh -T git@github.com` is Claude Code asking; the install has to work
// although it fails. Anything else is red: Git fetching, one of our
// repositories, or a call by our installer itself.
const PROBE = /^(-o ?\S+ |-T )*git@github\.com *$/;
const allowed = ([parent, args]) =>
  PROBE.test(args) && /(^| )-T /.test(args) && !/opum/i.test(args) && !/opum\.cjs|install\.(sh|ps1)/.test(parent);
const callsIn = (logs) => logs.filter((log) => existsSync(log))
  .flatMap((log) => readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
    const [parent, args = ""] = line.split("\t");
    // Windows hands on each argument in its quotes.
    return [parent, WINDOWS ? args.replaceAll('"', "") : args];
  }));
const sshLogs = [];

/** `npm root -g` is asked before anything writes; a world that isn't temporary stops the run. */
async function world(agents, usersOwnCodex = false, withBun = false) {
  // The native form also turns a short Windows name (RUNNER~1) into the full one, as where.exe prints it.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "opum-check-")));
  worlds.push(base);
  const home = join(base, "home");
  const prefix = join(base, "prefix");
  const bunInstall = join(home, ".bun");
  // Codex on Windows asks Windows for the user's folder and doesn't look at USERPROFILE, so a made-up
  // home is told to it by name; CODEX_HOME has to be there. On GitHub's machines one world leaves the
  // name out and so uses the folder that a person's Codex uses.
  const own = WINDOWS && usersOwnCodex && process.env.RUNNER_ENVIRONMENT === "github-hosted";
  const codexHome = own ? join(homedir(), ".codex") : join(home, ".codex");
  for (const folder of [home, prefix, join(base, "tmp"), join(base, "no-ssh"), ...(WINDOWS && !own ? [codexHome] : [])]) mkdirSync(folder);
  const ssh = standIn(base);
  const bin = WINDOWS ? prefix : join(prefix, "bin");
  const system = WINDOWS
    ? [`${process.env.SystemRoot}\\System32`, `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`,
        dirname(where("git")), dirname(where("pwsh"))]
    : ["/usr/bin", "/bin"];
  // Bun's command folder comes before npm's and Node's: where node and npm sit in
  // the same folder, the opum that Bun installed must still be the one that wins.
  const path = [join(base, "no-ssh"), ...(withBun ? [join(bunInstall, "bin"), BUN] : []), bin, value("--npm"),
    ...agents.map((name) => AGENTS[name]), value("--node", dirname(process.execPath)), ...system];
  const env = {
    PATH: path.filter(Boolean).join(delimiter),
    HOME: home,
    ...(withBun && { BUN_INSTALL: bunInstall }),
    npm_config_prefix: prefix,
    npm_config_cache: join(base, "cache"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    // From a packed commit, Core comes from the server here; the rest from npm.
    ...(source === "pack" && { npm_config_registry: `${server}/` }),
    TMPDIR: join(base, "tmp"),
    TERM: "xterm",
    // Git's own calls go to the stand-in too, so that they are seen.
    GIT_SSH_COMMAND: `"${ssh.forGit}"`,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: WINDOWS ? "NUL" : "/dev/null",
    ...(WINDOWS && {
      USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      TEMP: join(base, "tmp"), TMP: join(base, "tmp"), SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, ProgramFiles: process.env.ProgramFiles,
      ...(!own && { CODEX_HOME: codexHome }),
    }),
  };
  const at = { base, home, prefix, bunInstall, codexHome, env, agents, earlier: new Set(processes().map(([id]) => id)) };
  // Every ssh on the path: the stand-in first, and on Windows no ssh.exe at all,
  // which a program would start in place of a .cmd file.
  const found = spawnSync(WINDOWS ? "where.exe" : "which", WINDOWS ? ["ssh"] : ["-a", "ssh"], { env, encoding: "utf8" })
    .stdout.split(/\r?\n/).filter(Boolean);
  if (realpathLike(found[0] ?? "") !== realpathLike(ssh.onPath) || (WINDOWS && found.some((one) => /\.exe$/i.test(one)))) {
    console.log(`ssh in this world is ${found.join(", ") || "not found"}, not only the stand-in; stopping`);
    stopNow(1);
  }
  sshLogs.push(ssh.log);
  // No agent of the machine's own may be found, only the ones installed for this run.
  for (const name of ["claude", "codex"]) {
    const found = where(name, env);
    const wanted = agents.includes(name);
    if (wanted ? !realpathLike(found).startsWith(realpathLike(AGENTS[name])) : found !== "") {
      console.log(`${name} in this world is "${found}", ${wanted ? `not the one in ${AGENTS[name]}` : "and none may be"}; stopping`);
      stopNow(1);
    }
  }
  const root = await run(at, "npm", ["root", "-g"]);
  console.log(`world ${base}: npm ${where("npm", env)}, global folder ${root.out.trim()}`);
  if (!realpathLike(root.out.trim()).startsWith(realpathLike(prefix))) {
    console.log("not the temporary global folder; stopping");
    stopNow(1);
  }
  // Bun's command folder is asked before anything writes: `bun add -g` writes
  // there, so a Bun that names a folder outside the world stops the run.
  if (withBun) {
    // Older Buns answer only when their global folder has a package.json. It gets
    // an empty one for this question alone: the scenario starts with a Bun that
    // has installed nothing.
    const bunGlobal = join(bunInstall, "install", "global");
    mkdirSync(bunGlobal, { recursive: true });
    writeFileSync(join(bunGlobal, "package.json"), "{}\n");
    const bunBin = await run(at, "bun", ["pm", "bin", "-g"]);
    rmSync(join(bunInstall, "install"), { recursive: true });
    const folder = bunBin.out.trim();
    console.log(`world ${base}: bun ${where("bun", env)}, command folder ${folder}`);
    const sameFolder = (one, two) => realpathLike(one.replaceAll("\\", "/")).startsWith(`${realpathLike(two.replaceAll("\\", "/"))}/`);
    if (!sameFolder(folder, base)) {
      console.log("not Bun's temporary command folder; stopping");
      stopNow(1);
    }
  }
  return at;
}
const realpathLike = (path) => (WINDOWS ? path.toLowerCase() : path);

function where(name, env = process.env) {
  const found = spawnSync(WINDOWS ? "where.exe" : "which", [name], { env, encoding: "utf8" });
  return found.stdout.split(/\r?\n/)[0] ?? "";
}

/** One child in its own process group, with its output kept and cut at 32 MB. */
function call(file, argv, options) {
  let child;
  child = tracked(
    spawn(file, argv, {
      ...options,
      detached: !WINDOWS,
      windowsHide: WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
    }),
    () => termGroup(child),
    () => endGroup(child),
  );
  let out = "";
  let stdout = "";
  const keep = 32 * 1024 * 1024;
  child.stdout.on("data", (chunk) => {
    stdout = (stdout + chunk).slice(0, keep);
    out = (out + chunk).slice(0, keep);
  });
  child.stderr.on("data", (chunk) => {
    out = (out + chunk).slice(0, keep);
  });
  return new Promise((over) => {
    const timeout = setTimeout(() => over({ timeout: true }), options.timeout ?? 900_000);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      over({ code, signal });
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      over({ code: 1, message: error.message });
    });
  }).then((done) => {
    if (done.timeout) {
      endGroup(child);
      return { code: 99, out: `${out}\n[installer check] no answer in time; the whole group was ended`, stdout };
    }
    if (done.message) return { code: done.code, out: `${out}\n${done.message}`, stdout };
    const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
    return { code: done.signal ? 128 + (SIGNALS[done.signal] ?? 0) : done.code, out, stdout };
  });
}

/** One command in a world. On Windows through cmd.exe, which finds the .cmd shims. */
function run(at, command, args, more = {}) {
  const [file, argv] = WINDOWS ? [process.env.ComSpec, ["/d", "/c", command, ...args]] : [command, args];
  return call(file, argv, { env: { ...at.env, ...more }, cwd: at.home, timeout: 900_000 });
}

/** The public command: the script from the server, into the shell. */
function scriptCommand(shell, options) {
  // After publishing, the public command is the script that opum.ai serves; before that, the tag's.
  const url = `${{ npm: "https://opum.ai", tag: TAG_URL, pack: server }[source]}/install.${WINDOWS ? "ps1" : "sh"}`;
  if (!WINDOWS)
    return [shell, [...(shell === "zsh" ? ["-f"] : []), "-c", `curl -fsSL ${url} | sh -s -- ${options.join(" ")}`]];
  const text = options.length
    ? `& ([scriptblock]::Create((irm ${url}))) ${options.map((o) => `'${o}'`).join(" ")}; exit $LASTEXITCODE`
    : `irm ${url} | iex; exit $LASTEXITCODE`;
  return [shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", text]];
}

function install(at, options, shell = SHELLS[0]) {
  const [file, argv] = scriptCommand(shell, options);
  return call(where(file, at.env) || file, argv, { env: at.env, cwd: at.home, timeout: 900_000 });
}

/**
 * A script that stops. In PowerShell without a window it throws, and the process then ends with 1
 * whatever the code was; its message names the code.
 */
function stoppedWith(what, done, code) {
  if (!WINDOWS) return same(`${what}: exit code`, done.code, code, done.out);
  report(done.code === 1 && done.out.includes(`stopped with code ${code}.`), `${what}: exit code`,
    `got ${done.code}, expected 1 and "stopped with code ${code}."`, done.out);
}

/** The same in a terminal, with typed answers. A step: [wait for, type, seconds first]. */
async function typed(at, steps) {
  const [file, argv] = scriptCommand(SHELLS[0], []);
  if (!WINDOWS) {
    // terminal.py ends its child and answers 99 when a text never comes.
    return call("python3", [join(here, "terminal.py"), JSON.stringify(steps), file, ...argv],
      { env: at.env, cwd: at.home, timeout: 1_200_000 });
  }
  // Installed by the workflow for this job only; not a dependency of Core.
  const pty = createRequire(join(process.env.NODE_PTY, "x.js"))("node-pty");
  const child = pty.spawn(where(file, at.env), argv, { env: at.env, cwd: at.home, cols: 200, rows: 50 });
  const entry = {
    term: () => {
      try { child.kill(); } catch { /* gone */ }
    },
    kill: () => {
      try { child.kill(); } catch { /* gone */ }
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    },
  };
  running.add(entry);
  let out = "";
  let code;
  child.onData((data) => (out += data));
  child.onExit(({ exitCode }) => {
    code = exitCode;
    running.delete(entry);
  });
  const until = async (done, seconds) => {
    const last = Date.now() + seconds * 1000;
    while (!done() && Date.now() < last) await new Promise((later) => setTimeout(later, 100));
    return done();
  };
  let seen = 0;
  for (const [text, keys, pause] of steps) {
    if (!(await until(() => out.includes(text, seen) || code !== undefined, 600))) {
      entry.kill();
      return { code: 99, out: `${out}\n[installer check] never showed: ${text}` };
    }
    // A setup that ends before a question it should have asked is a failure too.
    if (!out.includes(text, seen)) {
      entry.kill();
      return { code: 99, out: `${out}\n[installer check] ended before it showed: ${text}` };
    }
    seen = out.indexOf(text, seen) + text.length;
    await new Promise((later) => setTimeout(later, pause * 1000));
    child.write(keys);
  }
  await until(() => code !== undefined, 900);
  if (code === undefined) entry.kill();
  return { code: code ?? 99, out };
}

// npm names what it installs in its command line, not the folder. On a runner nothing else installs Opum.
const NPM = /^(npm (i|install) |"?[^"]*?node(\.exe)?"? +"?[^"]*npm-cli\.js"? ).*@opum-ai\//;
// A hung agent install is ours too: the agents' folders lie outside the world.
const ours = (at, line) =>
  line.includes(at.base) || NPM.test(line) || at.agents.some((name) => AGENTS[name] && line.includes(AGENTS[name]));

/** Every process as [id, command line]. */
function processes() {
  const listed = WINDOWS
    ? spawnSync("powershell", ["-NoProfile", "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"], { encoding: "utf8" })
    : spawnSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" });
  if (listed.status !== 0) {
    console.log(`cannot list the processes (${listed.error?.message ?? listed.stderr}); stopping`);
    stopNow(1);
  }
  return listed.stdout.split(/\r?\n/).map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map(([, id, command]) => [id, command]);
}

/** What is left of this world's programs. A made-up npm shows that the search finds one. */
async function leftRunning(at) {
  const script = join(at.base, "tmp", "npm-cli.js");
  writeFileSync(script, "setTimeout(() => {}, 60000);\n");
  const control = spawn(process.execPath, [script, "install", "@opum-ai/control"]);
  await new Promise((later) => setTimeout(later, 1_000));
  // What ran before this world was made is someone else's.
  const found = processes().filter(([id, line]) => !at.earlier.has(id) && ours(at, line)).map(([, line]) => line);
  control.kill("SIGKILL");
  if (!found.some((line) => line.includes("@opum-ai/control"))) return ["the search did not find its control"];
  return found.filter((line) => !line.includes("@opum-ai/control"));
}

async function noneLeft(what, at) {
  const left = await leftRunning(at);
  same(`${what}: programs left running`, left.length, 0, left.join("\n"));
}

/** Every file below these folders, by name and content; symbolic links by their target. */
function contents(...folders) {
  const hash = createHash("sha256");
  let files = 0;
  const walk = (folder) => {
    // PowerShell keeps caches of its own there and writes them at every start.
    if (!existsSync(folder) || folder.endsWith(join("AppData", "Local", "Microsoft"))) return;
    // The two settings files are named directly.
    if (!statSync(folder).isDirectory()) {
      files += 1;
      hash.update(folder).update(readFileSync(folder));
      return;
    }
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        files += 1;
        hash.update(path).update(readlinkSync(path));
      } else if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        files += 1;
        hash.update(path).update(readFileSync(path));
      }
    }
  };
  for (const folder of folders) walk(folder);
  return { files, digest: hash.digest("hex") };
}

// The whole global folder, the plugins of both agents, the settings the
// installer writes in each agent's folder, and every file in the home folder.
// What the agents rewrite on every start (their state, history, telemetry and
// credentials under ~/.claude and ~/.codex, except those two settings files)
// is left out of the comparison.
const installedFiles = (at) =>
  contents(
    at.prefix,
    join(at.home, ".claude", "plugins", "cache"),
    join(at.home, ".codex", "plugins"),
    join(at.home, ".claude", "settings.json"),
    join(at.home, ".codex", "config.toml"),
    ...readdirSync(at.home, { withFileTypes: true })
      .filter((entry) => entry.name !== ".claude" && entry.name !== ".codex")
      .map((entry) => join(at.home, entry.name)),
  );

const version = async (at, name) =>
  JSON.parse(readFileSync(join((await run(at, "npm", ["root", "-g"])).out.trim(), name, "package.json"), "utf8")).version;

// npm 12 answers with a list where older ones give one value.
const view = async (at, name, field) =>
  [JSON.parse((await run(at, "npm", ["view", name, field, "--json"], { npm_config_registry: PUBLIC })).out)].flat(2);
const publishedOf = new Map();
const published = (at, name) => {
  if (!publishedOf.has(name)) publishedOf.set(name, view(at, name, "version").then((list) => list.at(-1)));
  return publishedOf.get(name);
};

/** The words of a setup that says it worked: Done, with the products, and no failure words. */
function doneWords(what, out, products) {
  holds(`${what}: the script says Done`, out, "Done.");
  for (const id of products.split(",")) holds(`${what}: the script names ${NAMES[id]}`, out, NAMES[id]);
  report(!out.includes("Not installed"), `${what}: nothing left uninstalled`, 'looked for "Not installed"');
  report(!out.includes("not everything was installed"), `${what}: not the half-done words`, 'looked for "not everything was installed"');
}

/** The versions `opum --version` and `opum <id> --version` print, compared with the expected ones. */
async function works(at, what, products = PRODUCTS) {
  const commands = [
    [["--version"], { core: true }],
    ...products.split(",").map((id) => [[id, "--version"], { core: false, id }]),
  ];
  for (const [args, kind] of commands) {
    const done = await run(at, "opum", args);
    same(`${what}: exit code of opum ${args.join(" ")}`, done.code, 0, done.out);
    const target = kind.core ? CORE_UNDER : await published(at, `@opum-ai/${kind.id}`);
    const agrees = kind.core ? coreVersionAgrees(target, done.stdout) : productVersionAgrees(target, done.stdout);
    report(agrees, `${what}: opum ${args.join(" ")} prints ${kind.core ? "Core" : `@opum-ai/${kind.id}`} ${target}`,
      `printed "${done.stdout.trim()}"`);
  }
}

/** The installed plugin's own files: both agents keep them in plugins/cache/<marketplace>/<plugin>/<version>. */
function pluginFiles(root, id) {
  const versions = join(root, "cache", "opum", `opum-${id}`);
  return existsSync(versions) &&
    readdirSync(versions, { recursive: true }).some((path) => /(^|[\\/])\.(claude|codex)-plugin[\\/]plugin\.json$/.test(String(path)));
}

/** What there is of a plugin below an agent's folder, for a log that says its files are missing. */
function traces(root, id) {
  if (!existsSync(root)) return `there is no ${root}`;
  const found = readdirSync(root, { recursive: true }).map(String).filter((path) => path.includes(`opum-${id}`));
  return `below ${root}: ${found.length} paths with opum-${id}: ${found.slice(0, 12).join(" | ")}`;
}

/**
 * What Codex itself says it hands to its model, without asking one: every skill it loaded, with its
 * file. That a plugin is listed as enabled doesn't show that its skills are loaded.
 */
async function loadedByCodex(at) {
  const done = await run(at, "codex", ["debug", "prompt-input"]);
  const loaded = done.code === 0 ? skillFiles(done.stdout) : new Map();
  if (loaded.size === 0) console.log(`codex debug prompt-input: exit code ${done.code}, no skill read\n${done.out.slice(-2000)}`);
  return loaded;
}

/** A plugin that isn't installed or isn't enabled is red; so is an unreadable list. */
async function listed(at, what) {
  for (const agent of at.agents) {
    const done = await run(at, agent, ["plugin", "list", "--json"]);
    same(`${what}: exit code of ${agent} plugin list`, done.code, 0, done.out);
    const loaded = agent === "codex" ? await loadedByCodex(at) : null;
    for (const id of PRODUCTS.split(",")) {
      const state = pluginState(agent, done.stdout, id);
      same(`${what}: ${agent} has opum-${id} installed and enabled`, state, "installed",
        `its answer is ${state}\n${done.stdout.slice(-2000)}`);
      const folder = agent === "claude" ? join(at.home, ".claude") : at.codexHome;
      if (agent === "claude") {
        const there = pluginFiles(join(folder, "plugins"), id);
        report(there, `${what}: the files of opum-${id} for claude are there`, there ? "looked for its plugin.json" : traces(folder, id));
        continue;
      }
      const files = loaded.get(`opum-${id}`) ?? [];
      const missing = files.filter((file) => !existsSync(file));
      report(mainSkillLoaded(files, at.codexHome, id) && missing.length === 0, `${what}: codex loads the skills of opum-${id}`,
        `${files.length} loaded, ${missing.length} of their files missing${files.length ? `, the first is ${files[0]}` : ""}`, traces(folder, id));
    }
  }
}

/** Source tag, before the first installation: the tag's scripts and npm's Core are the approved ones. */
async function released() {
  const wanted = RELEASED[CORE_UNDER] ?? {};
  for (const name of ["install.sh", "install.ps1"]) {
    const got = await fetch(`${TAG_URL}/${name}`);
    const digest = createHash("sha256").update(Buffer.from(await got.arrayBuffer())).digest("hex");
    report(got.status === 200 && isReleased(digest, wanted[name]), `${TAG_URL}/${name}`,
      `status ${got.status}, sha256 ${digest}, expected ${wanted[name]}`);
  }
  const at = await world([]);
  same("the registry npm uses", (await run(at, "npm", ["config", "get", "registry"])).stdout.trim(), PUBLIC);
  const integrity = (await run(at, "npm", ["view", `@opum-ai/core@${CORE_UNDER}`, "dist.integrity"])).stdout.trim();
  report(isReleased(integrity, wanted.integrity), `@opum-ai/core@${CORE_UNDER} on npm`, `${integrity}, expected ${wanted.integrity}`);
  if (failures > 0) {
    console.log("this is not the approved release; nothing was installed");
    stopNow(1);
  }
}

/** The newest published Core below the one under test. */
async function coreBefore(at) {
  const under = source === "pack" ? CORE_UNDER : await published(at, "@opum-ai/core");
  const number = (v) => v.split(".").reduce((sum, part) => sum * 1000 + Number(part), 0);
  return (await view(at, "@opum-ai/core", "versions"))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && number(v) < number(under))
    .sort((a, b) => number(a) - number(b))
    .at(-1);
}

const installed = async (at) => Object.fromEntries(
  await Promise.all(["core", "context", "tasks", "tracker"]
    .map(async (id) => [id, await version(at, `@opum-ai/${id}`)])),
);

async function update(what, versions, kept = false) {
  const at = await world([]);
  const wanted = await versions(at);
  const specs = Object.entries(wanted).map(([id, v]) => `@opum-ai/${id}@${v}`);
  const old = await run(at, "npm", ["install", "-g", "--ignore-scripts", ...specs], { npm_config_registry: PUBLIC });
  same(`${what}: exit code of installing ${specs.join(" ")}`, old.code, 0, old.out);
  const done = await install(at, ["--yes", "--products", "none"]);
  same(`${what}: exit code of the script`, done.code, 0, done.out);
  holds(`${what}: the script replaces the older Core`, done.out, `Replacing Opum Core ${wanted.core}`);
  const afterScript = await installed(at);
  same(`${what}: Core after the script`, afterScript.core, CORE_UNDER, done.out);
  // The proof that npm 12 wrote the files that the update has to recognise.
  if (WINDOWS && value("--npm"))
    holds(`${what}: npm 12's form of the command file`, readFileSync(join(at.prefix, "opum-tasks"), "utf8"), "PROG_EXE=");
  const updated = await run(at, "opum", ["update"]);
  same(`${what}: exit code of opum update`, updated.code, 0, updated.out);
  const afterUpdate = await installed(at);
  // `opum update` moves the products to the newest pair and leaves Core alone.
  same(`${what}: Core after the update`, afterUpdate.core, CORE_UNDER, updated.out);
  for (const id of ["context", "tasks", "tracker"]) {
    same(`${what}: ${id} after the update`, afterUpdate[id], await published(at, `@opum-ai/${id}`), updated.out);
    if (kept) same(`${what}: ${id} kept through the update`, afterUpdate[id], afterScript[id], updated.out);
  }
  if (kept) same(`${what}: Core kept through the update`, afterUpdate.core, afterScript.core, updated.out);
  for (const id of ["context", "tasks"]) {
    const printed = await run(at, "opum", [id, "--version"]);
    same(`${what}: exit code of opum ${id} --version`, printed.code, 0, printed.out);
    report(productVersionAgrees(await published(at, `@opum-ai/${id}`), printed.stdout),
      `${what}: opum ${id} --version names the published version`, `printed "${printed.stdout.trim()}"`);
  }
}

const withProducts = ["--yes", "--products", PRODUCTS];
// setup-bun's Bun is not on the path of a world: a new user has none.
const scenarios = {
  // Broken on purpose, to see that a refusal is one.
  async broken() {
    // Two made-up calls, one of each kind, through the stand-in itself.
    for (const [what, args, red] of [["a plain ssh -T", ["-T", "git@github.com"], 0],
      ["a call that names our repository", ["git@github.com", "git-upload-pack 'opum-ai/opum-marketplace.git'"], 1]]) {
      const base = mkdtempSync(join(tmpdir(), "opum-ssh-"));
      worlds.push(base);
      const made = standIn(base);
      const [file, argv] = WINDOWS ? [process.env.ComSpec, ["/d", "/c", made.onPath, ...args]] : [made.onPath, args];
      same(`${what}: exit code of the stand-in`, spawnSync(file, argv).status, 1);
      const calls = callsIn([made.log]);
      same(`${what}: calls recorded`, calls.length, 1);
      same(`${what}: red calls`, calls.filter((call) => !allowed(call)).length, red, calls.join("; "));
    }
    const present = (at, id) => existsSync(join(at.prefix, WINDOWS ? "" : "lib", "node_modules", "@opum-ai", id));
    // The script itself stops at an option it doesn't know, before it installs.
    const option = await world(["claude"]);
    const unknown = await install(option, ["--yes", "--no-such-option"]);
    stoppedWith("an option that doesn't exist", unknown, 2);
    same("an option that doesn't exist: Core installed", present(option, "core"), false);
    // Setup refuses a product it doesn't know.
    const product = await world(["claude"]);
    const done = await install(product, ["--yes", "--products", "no-such-product"]);
    stoppedWith("a product that doesn't exist", done, 2);
    holds("a product that doesn't exist: the refusal", done.out, "no-such-product");
    for (const id of PRODUCTS.split(",")) same(`a product that doesn't exist: ${id} installed`, present(product, id), false);
  },
  // Every system, once, with the real Bun the workflow hands over: a Core 1.0.2
  // that Bun installed is replaced, and the other global package stays.
  async bun() {
    if (!BUN) return;
    const at = await world([], false, true);
    const bunRoot = join(at.bunInstall, "install", "global", "node_modules");
    const seeded = await run(at, "bun", ["add", "-g", "--ignore-scripts", "@opum-ai/core@1.0.2", "typescript@5.9.3"],
      { npm_config_registry: PUBLIC });
    same("bun: exit code of installing Core 1.0.2 and typescript@5.9.3", seeded.code, 0, seeded.out);
    const first = await install(at, ["--yes", "--products", "none"]);
    same("bun: exit code of the script", first.code, 0, first.out);
    holds("bun: the script replaces the older Core", first.out, "Replacing Opum Core 1.0.2");
    const versionDone = await run(at, "opum", ["--version"]);
    same("bun: exit code of opum --version", versionDone.code, 0, versionDone.out);
    report(coreVersionAgrees(CORE_UNDER, versionDone.stdout), `bun: opum --version prints Core ${CORE_UNDER}`,
      `printed "${versionDone.stdout.trim()}"`);
    const helpDone = await run(at, "opum", ["setup", "--help"]);
    same("bun: exit code of opum setup --help", helpDone.code, 0, helpDone.out);
    // typescript@5.9.3, a devDependency of this repository: its command is tsc, it has no dependencies.
    same("bun: typescript@5.9.3 kept its version",
      JSON.parse(readFileSync(join(bunRoot, "typescript", "package.json"), "utf8")).version, "5.9.3");
    same("bun: npm's global folder holds no Core",
      existsSync(join(at.prefix, WINDOWS ? "" : "lib", "node_modules", "@opum-ai", "core")), false);
    const global = join(at.bunInstall, "install", "global");
    const before = contents(global);
    const second = await install(at, ["--yes", "--products", "none"]);
    same("bun: second run: exit code", second.code, 0, second.out);
    holds("bun: second run: is already installed", second.out, "is already installed");
    const after = contents(global);
    report(before.files > 0, "bun: second run: files to compare", before.files);
    same("bun: second run: contents of Bun's global folder", after.digest, before.digest);
    // Setup's file, not opum's own: without that one Bun's command is a dead link,
    // and on macOS and Linux nobody finds an opum there any more.
    rmSync(join(bunRoot, "@opum-ai", "core", "dist", "setup", "run.js"));
    const broken = contents(global);
    const repair = await install(at, ["--yes", "--products", "none"]);
    report(repair.code !== 0, "bun: exit code after a file of setup is gone", `got ${repair.code}, expected one other than 0`, repair.out);
    holds("bun: the repair words", repair.out, "Repairing with Bun also installs your other global Bun packages again");
    same("bun: the repair changed nothing", contents(global).digest, broken.digest);
  },
  // After publishing only: the public scripts are the repository's.
  async site() {
    for (const name of ["install.sh", "install.ps1"]) {
      const got = await fetch(`https://opum.ai/${name}`);
      same(`opum.ai/${name}: status`, got.status, 200);
      const digest = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      same(`opum.ai/${name}: same bytes as install/${name}`, digest(Buffer.from(await got.arrayBuffer())),
        digest(readFileSync(join(repo, "install", name))));
    }
  },
  async yes() {
    const at = await world(["claude", "codex"]);
    for (const [index, shell] of SHELLS.entries()) {
      const one = index === 0 ? at : await world(["claude", "codex"], true);
      const first = await install(one, withProducts, shell);
      same(`--yes through ${shell}: exit code`, first.code, 0, first.out);
      doneWords(`--yes through ${shell}`, first.out, PRODUCTS);
      await works(one, shell);
      await listed(one, shell);
    }
    const before = installedFiles(at);
    console.log("compared on the second run: the global folder, the plugins and settings of both agents, " +
      "and the home folder; the agents' own state, history and telemetry, and Windows' caches in AppData\\Local\\Microsoft, are left out (rewritten on every start)");
    const second = await install(at, withProducts);
    same("second run: exit code", second.code, 0, second.out);
    doneWords("second run", second.out, PRODUCTS);
    for (const id of PRODUCTS.split(","))
      report(second.out.includes(`Opum ${NAMES[id]} `) && second.out.includes("is already installed"),
        `second run: ${NAMES[id]} is already installed`, `looked for it in ${second.out.length} characters`, second.out);
    const after = installedFiles(at);
    report(before.files > 0, "second run: files to compare", before.files);
    same(`second run: contents of ${after.files} installed files`, after.digest.slice(0, 16), before.digest.slice(0, 16));
  },
  async agents() {
    for (const agents of [["claude"], ["codex"], []]) {
      const what = agents[0] ? `only ${agents[0]}` : "no agent";
      const at = await world(agents);
      const done = await install(at, withProducts);
      same(`${what}: exit code`, done.code, 0, done.out);
      doneWords(what, done.out, PRODUCTS);
      await works(at, what);
      await listed(at, what);
    }
  },
  async stalled() {
    const at = await world(["claude"]);
    at.env.npm_config_registry = `${server}/`;
    await fetch(`${server}/__stall?@opum-ai/context/-/`);
    const done = await install(at, withProducts);
    await fetch(`${server}/__stall`);
    stoppedWith("stalled download", done, 6);
    holds("stalled download: the last screen", done.out, "Not installed");
    same("stalled download: exit code of opum --version", (await run(at, "opum", ["--version"])).code, 0);
    await noneLeft("stalled download", at);
  },
  async update() {
    await update("update from the first releases", () => OLDEST);
    await update("Core replaced, products kept", async (at) => ({
      core: await coreBefore(at), context: await published(at, "@opum-ai/context"),
      tasks: await published(at, "@opum-ai/tasks"), tracker: await published(at, "@opum-ai/tracker"),
    }), true);
  },
  async typed() {
    const answered = await world(["claude"]);
    const done = await typed(answered, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "y\r", 1], ["Opum Tracker,", "n\r", 1], ["Enter for none:", "\r", 1],
    ]);
    same("typed answers: exit code", done.code, 0, done.out);
    doneWords("typed answers", done.out, "context");
    for (const [id, chosen] of [["context", true], ["tasks", false]])
      same(`typed answers: ${id} installed`, existsSync(join((await run(answered, "npm", ["root", "-g"])).out.trim(), "@opum-ai", id)), chosen);
    same("typed answers: tracker stayed out", existsSync(join((await run(answered, "npm", ["root", "-g"])).out.trim(), "@opum-ai", "tracker")), false);
    const plugged = await run(answered, "claude", ["plugin", "list", "--json"]);
    same("typed answers: exit code of claude plugin list", plugged.code, 0, plugged.out);
    for (const [id, wanted] of [["context", "installed"], ["tasks", "not installed"], ["tracker", "not installed"]]) {
      const state = pluginState("claude", plugged.stdout, id);
      same(`typed answers: claude has opum-${id}`, state, wanted, `its answer is ${state}\n${plugged.stdout.slice(-2000)}`);
    }

    const asked = await world(["claude"]);
    const stopped = await typed(asked, [["Opum Tasks,", "\x03", 1]]);
    same("Ctrl-C at a question: exit code", stopped.code, 130, stopped.out);
    holds("Ctrl-C at a question: the last screen", stopped.out, "Nothing else was changed.");
    await noneLeft("Ctrl-C at a question", asked);

    // A stalled download keeps npm running: one press asks, a second one forces.
    const busy = await world(["claude"]);
    busy.env.npm_config_registry = `${server}/`;
    await fetch(`${server}/__stall?@opum-ai/context/-/`);
    const forced = await typed(busy, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "y\r", 1], ["Opum Tracker,", "n\r", 1], ["Enter for none:", "\r", 1],
      ["Installing Opum Context", "\x03", 5], ["", "\x03", 3],
    ]);
    await fetch(`${server}/__stall`);
    // During an install Windows sends Ctrl-C to PowerShell too, which then ends with 1.
    report(forced.code === (WINDOWS ? 1 : 130) && forced.out.includes("Stopped."), "Ctrl-C during an install: exit code",
      `got ${forced.code}, expected ${WINDOWS ? 1 : 130} and "Stopped."`, forced.out);
    await noneLeft("Ctrl-C during an install", busy);
  },
  // Linux only, once: Tracker, with Bun from npm.
  async tracker() {
    const at = await world(["claude"]);
    const done = await typed(at, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "n\r", 1], ["Opum Tracker,", "y\r", 1],
      ["Install Bun from npm now?", "y\r", 1], ["Enter for none:", "\r", 1],
    ]);
    same("Tracker with Bun from npm: exit code", done.code, 0, done.out);
    doneWords("Tracker with Bun from npm", done.out, "tracker");
    await works(at, "Tracker with Bun from npm", "tracker");
  },
  // Windows only: both shells started with the settings Windows ships
  // (-NoProfile -ExecutionPolicy Restricted). opum.cmd and npm.cmd work and end
  // with 0, and opum.cmd prints the installed version; as a control, a bare
  // `opum --version` never prints it, so the setting is really on.
  async settings() {
    if (!WINDOWS) return;
    const at = await world([]);
    const done = await install(at, ["--yes", "--products", "none"]);
    same("default settings: exit code of the script", done.code, 0, done.out);
    for (const shell of SHELLS) {
      const what = `default settings, ${shell}`;
      const byCmd = await call(where(shell, at.env), ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", "opum.cmd --version"],
        { env: at.env, cwd: at.home, timeout: 900_000 });
      same(`${what}: opum.cmd --version ends with 0`, byCmd.code, 0, byCmd.out);
      report(coreVersionAgrees(CORE_UNDER, byCmd.stdout), `${what}: opum.cmd --version prints Core ${CORE_UNDER}`,
        `printed "${byCmd.stdout.trim()}"`, byCmd.out);
      const byNpm = await call(where(shell, at.env), ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", "npm.cmd --version"],
        { env: at.env, cwd: at.home, timeout: 900_000 });
      same(`${what}: npm.cmd --version ends with 0`, byNpm.code, 0, byNpm.out);
      const bare = await call(where(shell, at.env), ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", "opum --version"],
        { env: at.env, cwd: at.home, timeout: 900_000 });
      report(plainCommandRefused(CORE_UNDER, bare.stdout), `${what}: opum --version doesn't print it`, `printed "${bare.stdout.trim()}"`, bare.out);
    }
  },
};
const EVERYWHERE = ["yes", "agents", "stalled", "update", "typed", "settings"];

// The server is a process of its own: the checks above wait without it.
served = spawn(process.execPath, [join(here, "registry.mjs"), "--repo", repo,
  ...(source === "pack" ? ["--core", value("--core")] : [])], { stdio: ["ignore", "pipe", "inherit"] });
// Also when a check stops the run: the server left behind would hold the step open.
process.on("exit", () => served.kill());
const server = await new Promise((ready) => served.stdout.once("data", (line) => ready(String(line).trim())));
if (source === "tag") await released();
let scenarioChecks = 0;
let scenarioExpected = 0;
try {
  for (const name of value("--only", EVERYWHERE.join(",")).split(",")) {
    console.log(`\n== ${name}`);
    // A scenario that breaks is one failure; the others still report.
    const before = checks;
    try {
      await scenarios[name]();
    } catch (error) {
      report(false, `${name} ran to its end`, error.message, error.stack);
    }
    const ran = checks - before;
    const wanted = expectedChecks(name, { shells: SHELLS.length, products: PRODUCTS.split(",").length, windows: WINDOWS, npm12: WINDOWS && Boolean(value("--npm")) });
    scenarioChecks += ran;
    scenarioExpected += wanted;
    report(ranAsExpected(ran, wanted), `${name}: checks run`, `got ${ran}, expected ${wanted}`);
  }
} finally {
  // Every call any world made to ssh, also after a failure.
  const calls = callsIn(sshLogs);
  const lines = calls.map(([parent, args]) => `ssh called${allowed([parent, args]) ? "" : " (RED)"}: ${args} (by ${parent})`);
  for (const line of lines) console.log(line);
  // For the workflow's upload: command lines only, no environment.
  if (process.env.CHECK_LOGS)
    appendFileSync(join(process.env.CHECK_LOGS, "ssh-calls.txt"), [`run ${process.argv.slice(2).join(" ")}`, ...lines, ""].join("\n"));
  const red = lines.filter((line) => line.startsWith("ssh called (RED)"));
  probes = calls.length - red.length;
  same(`ssh calls that are red, of ${calls.length} in ${sshLogs.length} worlds`, red.length, 0, red.join("\n"));
  served.kill();
}
removeWorlds();
console.log(`\nINSTALLER CHECK: ${checks - failures} of ${checks} PASS, ${probes} allowed ssh probes (${VERSIONS}); ` +
  `${scenarioChecks} of ${scenarioExpected} expected checks; source ${source}, Core ${CORE_UNDER}, ` +
  `commit ${COMMIT}, script from ${SCRIPT_FROM}`);
// On GitHub, at the top of the run's page.
if (process.env.GITHUB_ACTIONS && (failures > 0 || checks === 0))
  console.log(`::error title=installer check::${VERSIONS}: ${failures} of ${checks} checks failed`);
process.exit(checks > 0 && failures === 0 ? 0 : 1);
