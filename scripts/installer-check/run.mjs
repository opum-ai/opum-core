// The checks of installer-check.yml: real installs with the real agents, each in
// its own made-up computer (home, npm global folder and cache).
//
//   node run.mjs --source pack|npm --claude <bin folder> --codex <bin folder>
//                [--core <tarball>] [--npm <bin folder>] [--node <bin folder>] [--only a,b]
//
// Every check prints what it compared. A run without a check is a failure.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
const PRODUCTS = "tasks,context";
const SHELLS = WINDOWS ? ["powershell", "pwsh"] : process.platform === "darwin" ? ["sh", "zsh"] : ["sh"];
const PUBLIC = "https://registry.npmjs.org/";
/** The first releases people may still have, for the update. */
const OLDEST = { core: "1.0.0", context: "1.0.1", tasks: "1.0.1", tracker: "1.0.0" };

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
  .flatMap((log) => readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean).map((line) => line.split("\t")));
const sshLogs = [];

/** `npm root -g` is asked before anything writes; a world that isn't temporary stops the run. */
function world(agents) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "opum-check-")));
  const home = join(base, "home");
  const prefix = join(base, "prefix");
  for (const folder of [home, prefix, join(base, "tmp"), join(base, "no-ssh")]) mkdirSync(folder);
  const ssh = standIn(base);
  const bin = WINDOWS ? prefix : join(prefix, "bin");
  const system = WINDOWS
    ? [`${process.env.SystemRoot}\\System32`, `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`,
        dirname(where("git")), dirname(where("pwsh"))]
    : ["/usr/bin", "/bin"];
  const path = [join(base, "no-ssh"), bin, value("--npm"), ...agents.map((name) => AGENTS[name]), value("--node", dirname(process.execPath)),
    ...system];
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
    // Git's own calls go to the stand-in too, so that they are seen.
    GIT_SSH_COMMAND: `"${ssh.forGit}"`,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: WINDOWS ? "NUL" : "/dev/null",
    ...(WINDOWS && {
      USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      TEMP: join(base, "tmp"), TMP: join(base, "tmp"), SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, ProgramFiles: process.env.ProgramFiles,
    }),
  };
  const at = { base, home, prefix, env, agents, earlier: new Set(processes().map(([id]) => id)) };
  // Every ssh on the path: the stand-in first, and on Windows no ssh.exe at all,
  // which a program would start in place of a .cmd file.
  const found = spawnSync(WINDOWS ? "where.exe" : "which", WINDOWS ? ["ssh"] : ["-a", "ssh"], { env, encoding: "utf8" })
    .stdout.split(/\r?\n/).filter(Boolean);
  if (realpathLike(found[0] ?? "") !== realpathLike(ssh.onPath) || (WINDOWS && found.some((one) => /\.exe$/i.test(one)))) {
    console.log(`ssh in this world is ${found.join(", ") || "not found"}, not only the stand-in; stopping`);
    process.exit(1);
  }
  sshLogs.push(ssh.log);
  // No agent of the machine's own may be found, only the ones installed for this run.
  for (const name of ["claude", "codex"]) {
    const found = where(name, env);
    const wanted = agents.includes(name);
    if (wanted ? !realpathLike(found).startsWith(realpathLike(AGENTS[name])) : found !== "") {
      console.log(`${name} in this world is "${found}", ${wanted ? `not the one in ${AGENTS[name]}` : "and none may be"}; stopping`);
      process.exit(1);
    }
  }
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
  // After publishing, the public command from opum.ai (plan 5.3).
  const url = `${source === "npm" ? "https://opum.ai" : server}/install.${WINDOWS ? "ps1" : "sh"}`;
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

// npm names what it installs in its command line, not the folder. On a runner nothing else installs Opum.
const NPM = /^(npm (i|install) |"?[^"]*?node(\.exe)?"? +"?[^"]*npm-cli\.js"? ).*@opum-ai\//;
const ours = (at, line) => line.includes(at.base) || NPM.test(line);

/** Every process as [id, command line]. */
function processes() {
  const listed = WINDOWS
    ? spawnSync("powershell", ["-NoProfile", "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"], { encoding: "utf8" })
    : spawnSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" });
  if (listed.status !== 0) {
    console.log(`cannot list the processes (${listed.error?.message ?? listed.stderr}); stopping`);
    process.exit(1);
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

function works(at, what, products = PRODUCTS) {
  for (const args of [["--version"], ...products.split(",").map((id) => [id, "--version"])]) {
    const done = run(at, "opum", args);
    same(`${what}: exit code of opum ${args.join(" ")}`, done.code, 0, done.out);
  }
}

function listed(at, what) {
  for (const agent of at.agents) {
    const done = run(at, agent, ["plugin", "list"]);
    same(`${what}: exit code of ${agent} plugin list`, done.code, 0, done.out);
    for (const id of PRODUCTS.split(",")) holds(`${what}: ${agent} lists opum-${id}`, done.out, `opum-${id}`);
  }
}

// npm 12 answers with a list where older ones give one value.
const view = (at, name, field) =>
  [JSON.parse(run(at, "npm", ["view", name, field, "--json"], { npm_config_registry: PUBLIC }).out)].flat(2);
const published = (at, name) => view(at, name, "version").at(-1);

/** The newest published Core below the one under test. */
function coreBefore(at) {
  const under = source === "pack" ? JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version
    : published(at, "@opum-ai/core");
  const number = (v) => v.split(".").reduce((sum, part) => sum * 1000 + Number(part), 0);
  return view(at, "@opum-ai/core", "versions")
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && number(v) < number(under))
    .sort((a, b) => number(a) - number(b))
    .at(-1);
}

function update(what, versions) {
  const at = world([]);
  const wanted = versions(at);
  const specs = Object.entries(wanted).map(([id, v]) => `@opum-ai/${id}@${v}`);
  const old = run(at, "npm", ["install", "-g", "--ignore-scripts", ...specs], { npm_config_registry: PUBLIC });
  same(`${what}: exit code of installing ${specs.join(" ")}`, old.code, 0, old.out);
  const done = install(at, ["--yes", "--products", "none"]);
  same(`${what}: exit code of the script`, done.code, 0, done.out);
  holds(`${what}: the script replaces the older Core`, done.out, `Replacing Opum Core ${wanted.core}`);
  const updated = run(at, "opum", ["update"]);
  same(`${what}: exit code of opum update`, updated.code, 0, updated.out);
  for (const id of ["context", "tasks", "tracker"])
    same(`${what}: ${id} after the update`, version(at, `@opum-ai/${id}`), published(at, `@opum-ai/${id}`), updated.out);
  for (const id of ["context", "tasks"])
    same(`${what}: exit code of opum ${id} --version`, run(at, "opum", [id, "--version"]).code, 0);
}

const withProducts = ["--yes", "--products", PRODUCTS];
// setup-bun's Bun is not on the path of a world: a new user has none.
const scenarios = {
  // Broken on purpose, to see that a refusal is one.
  broken() {
    // Two made-up calls, one of each kind, through the stand-in itself.
    for (const [what, args, red] of [["a plain ssh -T", ["-T", "git@github.com"], 0],
      ["a call that names our repository", ["git@github.com", "git-upload-pack 'opum-ai/opum-marketplace.git'"], 1]]) {
      const made = standIn(mkdtempSync(join(tmpdir(), "opum-ssh-")));
      const [file, argv] = WINDOWS ? [process.env.ComSpec, ["/d", "/c", made.onPath, ...args]] : [made.onPath, args];
      same(`${what}: exit code of the stand-in`, spawnSync(file, argv).status, 1);
      const calls = callsIn([made.log]);
      same(`${what}: calls recorded`, calls.length, 1);
      same(`${what}: red calls`, calls.filter((call) => !allowed(call)).length, red, calls.join("; "));
    }
    const present = (at, id) => existsSync(join(at.prefix, WINDOWS ? "" : "lib", "node_modules", "@opum-ai", id));
    // The script itself stops at an option it doesn't know, before it installs.
    const option = world(["claude"]);
    const unknown = install(option, ["--yes", "--no-such-option"]);
    same("an option that doesn't exist: exit code", unknown.code, 2, unknown.out);
    same("an option that doesn't exist: Core installed", present(option, "core"), false);
    // Setup refuses a product it doesn't know.
    const product = world(["claude"]);
    const done = install(product, ["--yes", "--products", "no-such-product"]);
    same("a product that doesn't exist: exit code", done.code, 2, done.out);
    holds("a product that doesn't exist: the refusal", done.out, "no-such-product");
    for (const id of PRODUCTS.split(",")) same(`a product that doesn't exist: ${id} installed`, present(product, id), false);
  },
  // After publishing only: the public scripts are the repository's (plan 5.3).
  async site() {
    for (const name of ["install.sh", "install.ps1"]) {
      const got = await fetch(`https://opum.ai/${name}`);
      same(`opum.ai/${name}: status`, got.status, 200);
      const digest = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      same(`opum.ai/${name}: same bytes as install/${name}`, digest(Buffer.from(await got.arrayBuffer())),
        digest(readFileSync(join(repo, "install", name))));
    }
  },
  yes() {
    const at = world(["claude", "codex"]);
    for (const [index, shell] of SHELLS.entries()) {
      const one = index === 0 ? at : world(["claude", "codex"]);
      const first = install(one, withProducts, shell);
      same(`--yes through ${shell}: exit code`, first.code, 0, first.out);
      works(one, shell);
      listed(one, shell);
    }
    const before = installedFiles(at);
    const second = install(at, withProducts);
    same("second run: exit code", second.code, 0, second.out);
    const after = installedFiles(at);
    report(before.files > 0, "second run: files to compare", before.files);
    same(`second run: contents of ${after.files} installed files`, after.digest.slice(0, 16), before.digest.slice(0, 16));
  },
  agents() {
    for (const agents of [["claude"], ["codex"], []]) {
      const what = agents[0] ? `only ${agents[0]}` : "no agent";
      const at = world(agents);
      const done = install(at, withProducts);
      same(`${what}: exit code`, done.code, 0, done.out);
      works(at, what);
      listed(at, what);
    }
  },
  async stalled() {
    const at = world(["claude"]);
    at.env.npm_config_registry = `${server}/`;
    await fetch(`${server}/__stall?@opum-ai/context/-/`);
    const done = install(at, withProducts);
    await fetch(`${server}/__stall`);
    same("stalled download: exit code", done.code, 6, done.out);
    holds("stalled download: the last screen", done.out, "Not installed");
    same("stalled download: exit code of opum --version", run(at, "opum", ["--version"]).code, 0);
    await noneLeft("stalled download", at);
  },
  update() {
    update("update from the first releases", () => OLDEST);
    update("update from the newest releases", (at) => ({
      core: coreBefore(at), context: published(at, "@opum-ai/context"),
      tasks: published(at, "@opum-ai/tasks"), tracker: published(at, "@opum-ai/tracker"),
    }));
  },
  async typed() {
    const answered = world(["claude"]);
    const done = await typed(answered, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "y\r", 1], ["Opum Tracker,", "n\r", 1], ["Enter for none:", "\r", 1],
    ]);
    same("typed answers: exit code", done.code, 0, done.out);
    for (const [id, chosen] of [["context", true], ["tasks", false]])
      same(`typed answers: ${id} installed`, existsSync(join(run(answered, "npm", ["root", "-g"]).out.trim(), "@opum-ai", id)), chosen);

    const asked = world(["claude"]);
    const stopped = await typed(asked, [["Opum Tasks,", "\x03", 1]]);
    same("Ctrl-C at a question: exit code", stopped.code, 130, stopped.out);
    holds("Ctrl-C at a question: the last screen", stopped.out, "Nothing else was changed.");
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
    same("Ctrl-C during an install: exit code", forced.code, 130, forced.out);
    await noneLeft("Ctrl-C during an install", busy);
  },
  // Linux only, once: Tracker, with Bun from npm.
  async tracker() {
    const at = world(["claude"]);
    const done = await typed(at, [
      ["Opum Tasks,", "n\r", 1], ["Opum Context,", "n\r", 1], ["Opum Tracker,", "y\r", 1],
      ["Install Bun from npm now?", "y\r", 1], ["Enter for none:", "\r", 1],
    ]);
    same("Tracker with Bun from npm: exit code", done.code, 0, done.out);
    works(at, "Tracker with Bun from npm", "tracker");
  },
};
const EVERYWHERE = ["yes", "agents", "stalled", "update", "typed"];

// The server is a process of its own: the checks above wait without it.
const served = spawn(process.execPath, [join(here, "registry.mjs"), "--repo", repo,
  ...(source === "pack" ? ["--core", value("--core")] : [])], { stdio: ["ignore", "pipe", "inherit"] });
// Also when a check stops the run: the server left behind would hold the step open.
process.on("exit", () => served.kill());
const server = await new Promise((ready) => served.stdout.once("data", (line) => ready(String(line).trim())));
try {
  for (const name of value("--only", EVERYWHERE.join(",")).split(",")) {
    console.log(`\n== ${name}`);
    // A scenario that breaks is one failure; the others still report.
    try {
      await scenarios[name]();
    } catch (error) {
      report(false, `${name} ran to its end`, error.message, error.stack);
    }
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
console.log(`\nINSTALLER CHECK: ${checks - failures} of ${checks} PASS, ${probes} allowed ssh probes (${VERSIONS})`);
// On GitHub, at the top of the run's page.
if (process.env.GITHUB_ACTIONS && (failures > 0 || checks === 0))
  console.log(`::error title=installer check::${VERSIONS}: ${failures} of ${checks} checks failed`);
process.exit(checks > 0 && failures === 0 ? 0 : 1);
