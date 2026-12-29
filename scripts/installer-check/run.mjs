// The checks of installer-check.yml: real installs with the real agents, each in
// its own made-up computer (home, npm global folder and cache).
//
//   node run.mjs --source pack|npm --claude <bin folder> --codex <bin folder>
//                [--core <tarball>] [--npm <bin folder>] [--only a,b]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WINDOWS = process.platform === "win32";
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const value = (flag, other) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : other);
const source = value("--source", "pack");
const AGENTS = { claude: value("--claude"), codex: value("--codex") };
// Context until the Tasks plugin is small (OTSK-754): its download can take
// longer than everything else together.
const PRODUCTS = value("--products", "context");
const SHELLS = WINDOWS ? ["powershell", "pwsh"] : process.platform === "darwin" ? ["sh", "zsh"] : ["sh"];
/** What was published before this Core, for the update. */
const BEFORE = ["@opum-ai/core@1.0.0", "@opum-ai/context@1.0.1", "@opum-ai/tasks@1.0.1", "@opum-ai/tracker@1.0.0"];

let failures = 0;
let checks = 0;
function check(what, ok, shown = "") {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok && shown) console.log(shown.slice(-4000));
}

/** `npm root -g` is asked before anything writes; a world that isn't temporary stops the run. */
function world(agents) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "opum-check-")));
  const home = join(base, "home");
  const prefix = join(base, "prefix");
  for (const folder of [home, prefix, join(base, "tmp")]) mkdirSync(folder);
  const bin = WINDOWS ? prefix : join(prefix, "bin");
  const system = WINDOWS
    ? [`${process.env.SystemRoot}\\System32`, `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`,
        dirname(where("git")), dirname(where("pwsh"))]
    : ["/usr/bin", "/bin"];
  const path = [bin, value("--npm"), dirname(process.execPath), ...agents.map((name) => AGENTS[name]), ...system];
  const env = {
    PATH: path.filter(Boolean).join(delimiter),
    HOME: home,
    npm_config_prefix: prefix,
    npm_config_cache: join(base, "cache"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    // From a packed commit, Core comes from the server here; the rest from npm.
    ...(source === "pack" && { npm_config_registry: `${server}/` }),
    TMPDIR: join(base, "tmp"),
    TERM: "xterm",
    ...(WINDOWS && {
      USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      TEMP: join(base, "tmp"), TMP: join(base, "tmp"), SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, ProgramFiles: process.env.ProgramFiles,
    }),
  };
  const at = { base, home, prefix, env, agents };
  const root = run(at, "npm", ["root", "-g"]);
  console.log(`world ${base}: npm ${where("npm", env)}, global folder ${root.out.trim()}`);
  if (!realpathLike(root.out.trim()).startsWith(realpathLike(prefix))) {
    console.log("not the temporary global folder; stopping");
    process.exit(1);
  }
  return at;
}
const realpathLike = (path) => (WINDOWS ? path.toLowerCase() : path);

function where(name, env = process.env) {
  const found = spawnSync(WINDOWS ? "where.exe" : "which", [name], { env, encoding: "utf8" });
  return found.stdout.split(/\r?\n/)[0] ?? "";
}

/** One command in a world. On Windows through cmd.exe, which finds the .cmd shims. */
function run(at, command, args, more = {}) {
  const [file, argv] = WINDOWS ? [process.env.ComSpec, ["/d", "/c", command, ...args]] : [command, args];
  const done = spawnSync(file, argv, { env: { ...at.env, ...more }, cwd: at.home, encoding: "utf8", input: "",
    timeout: 900_000, maxBuffer: 32 * 1024 * 1024 });
  return { code: done.status, out: `${done.stdout ?? ""}${done.stderr ?? ""}` };
}

/** The public command: the script from the server, into the shell. */
function scriptCommand(shell, options) {
  const url = `${server}/install.${WINDOWS ? "ps1" : "sh"}`;
  if (!WINDOWS)
    return [shell, [...(shell === "zsh" ? ["-f"] : []), "-c", `curl -fsSL ${url} | sh -s -- ${options.join(" ")}`]];
  const text = options.length
    ? `& ([scriptblock]::Create((irm ${url}))) ${options.map((o) => `'${o}'`).join(" ")}; exit $LASTEXITCODE`
    : `irm ${url} | iex; exit $LASTEXITCODE`;
  return [shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", text]];
}

function install(at, options, shell = SHELLS[0]) {
  const [file, argv] = scriptCommand(shell, options);
  const done = spawnSync(where(file, at.env) || file, argv, { env: at.env, cwd: at.home, encoding: "utf8", input: "",
    timeout: 900_000, maxBuffer: 32 * 1024 * 1024 });
  return { code: done.status, out: `${done.stdout ?? ""}${done.stderr ?? ""}` };
}

/** The same in a terminal, with typed answers. A step: [wait for, type, seconds first]. */
async function typed(at, steps) {
  const [file, argv] = scriptCommand(SHELLS[0], []);
  if (!WINDOWS) {
    const done = spawnSync("python3", [join(here, "terminal.py"), JSON.stringify(steps), file, ...argv],
      { env: at.env, cwd: at.home, encoding: "utf8", timeout: 1_200_000, maxBuffer: 32 * 1024 * 1024 });
    return { code: done.status, out: done.stdout ?? "" };
  }
  // Installed by the workflow for this job only; not a dependency of Core.
  const pty = createRequire(join(process.env.NODE_PTY, "x.js"))("node-pty");
  const child = pty.spawn(where(file, at.env), argv, { env: at.env, cwd: at.home, cols: 200, rows: 50 });
  let out = "";
  let code;
  child.onData((data) => (out += data));
  child.onExit(({ exitCode }) => (code = exitCode));
  const until = async (done, seconds) => {
    const last = Date.now() + seconds * 1000;
    while (!done() && Date.now() < last) await new Promise((later) => setTimeout(later, 100));
    return done();
  };
  let seen = 0;
  for (const [text, keys, pause] of steps) {
    if (!(await until(() => out.includes(text, seen) || code !== undefined, 600)) || !out.includes(text, seen)) break;
    seen = out.indexOf(text, seen) + text.length;
    await new Promise((later) => setTimeout(later, pause * 1000));
    child.write(keys);
  }
  await until(() => code !== undefined, 900);
  if (code === undefined) child.kill();
  return { code: code ?? 99, out };
}

// npm names the packages it installs in its command line, not the folder.
const ours = (at, line) => line.includes(at.base) || /\bnpm(-cli\.js)?"? .*@opum-ai\//.test(line);

function processes() {
  const listed = WINDOWS
    ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object CommandLine"],
        { encoding: "utf8" })
    : spawnSync("ps", ["-A", "-o", "command="], { encoding: "utf8" });
  return listed.stdout.split(/\r?\n/);
}

/** What is left of this world's programs. A made-up npm shows that the search finds one. */
async function leftRunning(at) {
  const control = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "npm-cli.js", "install", "@opum-ai/control"]);
  await new Promise((later) => setTimeout(later, 1_000));
  const found = processes().filter((line) => ours(at, line));
  control.kill("SIGKILL");
  if (!found.some((line) => line.includes("@opum-ai/control"))) return ["the search did not find its control"];
  return found.filter((line) => !line.includes("@opum-ai/control"));
}

async function noneLeft(what, at) {
  const left = await leftRunning(at);
  check(`${what}: nothing left running`, left.length === 0, left.join("\n"));
}

/** Every file below these folders, by name and content. */
function contents(...folders) {
  const hash = createHash("sha256");
  let files = 0;
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        files += 1;
        hash.update(path).update(readFileSync(path));
      }
    }
  };
  for (const folder of folders) if (existsSync(folder)) walk(folder);
  return { files, digest: hash.digest("hex") };
}

const installedFiles = (at) =>
  contents(at.prefix, join(at.home, ".claude", "plugins", "cache"), join(at.home, ".codex", "plugins"));

const version = (at, name) =>
  JSON.parse(readFileSync(join(run(at, "npm", ["root", "-g"]).out.trim(), name, "package.json"), "utf8")).version;

function works(at, what) {
  for (const args of [["--version"], ...PRODUCTS.split(",").map((id) => [id, "--version"])]) {
    const done = run(at, "opum", args);
    check(`${what}: opum ${args.join(" ")} runs`, done.code === 0, done.out);
  }
}

function listed(at, what) {
  for (const agent of at.agents) {
    const done = run(at, agent, ["plugin", "list"]);
    for (const id of PRODUCTS.split(","))
      check(`${what}: ${agent} lists opum-${id}`, done.code === 0 && done.out.includes(`opum-${id}`), done.out);
  }
}

const withProducts = ["--yes", "--products", PRODUCTS];
// setup-bun's Bun is not on the path of a world: a new user has none.
const scenarios = {
  yes() {
    const at = world(["claude", "codex"]);
    for (const [index, shell] of SHELLS.entries()) {
      const one = index === 0 ? at : world(["claude", "codex"]);
      const first = install(one, withProducts, shell);
      check(`--yes through ${shell}: exit 0`, first.code === 0, first.out);
      works(one, shell);
      listed(one, shell);
    }
    const before = installedFiles(at);
    const second = install(at, withProducts);
    check("second run: exit 0", second.code === 0, second.out);
    const after = installedFiles(at);
    check(`second run: ${before.files} installed files, all equal`, before.files > 0 && before.digest === after.digest);
  },
  agents() {
    for (const agents of [["claude"], ["codex"], []]) {
      const what = agents[0] ? `only ${agents[0]}` : "no agent";
      const at = world(agents);
      const done = install(at, withProducts);
      check(`${what}: exit 0`, done.code === 0, done.out);
      works(at, what);
      listed(at, what);
    }
  },
  async stalled() {
    const at = world(["claude"]);
    at.env.npm_config_registry = `${server}/`;
    await fetch(`${server}/__stall?@opum-ai/${PRODUCTS.split(",")[0]}/-/`);
    const done = install(at, withProducts);
    await fetch(`${server}/__stall`);
    check("stalled download: exit 6 and the product is named", done.code === 6 && done.out.includes("Not installed"), done.out);
    check("stalled download: Core still runs", run(at, "opum", ["--version"]).code === 0);
    await noneLeft("stalled download", at);
  },
  update() {
    const at = world([]);
    const old = run(at, "npm", ["install", "-g", "--ignore-scripts", ...BEFORE], { npm_config_registry: "https://registry.npmjs.org/" });
    check("update: the published versions install", old.code === 0, old.out);
    const done = install(at, ["--yes", "--products", "none"]);
    check("update: the script replaces the older Core", done.code === 0 && done.out.includes("Replacing Opum Core 1.0.0"), done.out);
    const updated = run(at, "opum", ["update"]);
    check("update: opum update exits 0", updated.code === 0, updated.out);
    for (const id of ["context", "tasks", "tracker"]) {
      const latest = run(at, "npm", ["view", `@opum-ai/${id}`, "version"]).out.trim();
      check(`update: ${id} is ${latest}`, version(at, `@opum-ai/${id}`) === latest, updated.out);
    }
    for (const id of ["context", "tasks"]) check(`update: opum ${id} runs`, run(at, "opum", [id, "--version"]).code === 0);
  },
  async typed() {
    const answered = world(["claude"]);
    const done = await typed(answered, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "y\r", 1], ["Opum Tracker,", "n\r", 1], ["Enter for none:", "\r", 1],
    ]);
    check("typed answers: exit 0", done.code === 0, done.out);
    check("typed answers: Context is installed", existsSync(join(run(answered, "npm", ["root", "-g"]).out.trim(), "@opum-ai", "context")));

    const asked = world(["claude"]);
    const stopped = await typed(asked, [["Opum Tasks,", "\x03", 1]]);
    check("Ctrl-C at a question: exit 130", stopped.code === 130 && stopped.out.includes("Nothing else was changed."), stopped.out);
    await noneLeft("Ctrl-C at a question", asked);

    // A stalled download keeps npm running: one press asks, a second one forces.
    const busy = world(["claude"]);
    busy.env.npm_config_registry = `${server}/`;
    await fetch(`${server}/__stall?@opum-ai/context/-/`);
    const forced = await typed(busy, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "y\r", 1], ["Opum Tracker,", "n\r", 1], ["Enter for none:", "\r", 1],
      ["Installing Opum Context", "\x03", 5], ["", "\x03", 3],
    ]);
    await fetch(`${server}/__stall`);
    check("Ctrl-C during an install: exit 130", forced.code === 130, forced.out);
    await noneLeft("Ctrl-C during an install", busy);
  },
};

// The server is a process of its own: the checks above wait without it.
const served = spawn(process.execPath, [join(here, "registry.mjs"), "--repo", repo,
  ...(source === "pack" ? ["--core", value("--core")] : [])], { stdio: ["ignore", "pipe", "inherit"] });
const server = await new Promise((ready) => served.stdout.once("data", (line) => ready(String(line).trim())));
try {
  for (const name of value("--only", Object.keys(scenarios).join(",")).split(",")) {
    console.log(`\n== ${name}`);
    await scenarios[name]();
  }
} finally {
  served.kill();
}
console.log(`\nINSTALLER CHECK: ${checks - failures} of ${checks} PASS`);
process.exit(checks > 0 && failures === 0 ? 0 : 1);
