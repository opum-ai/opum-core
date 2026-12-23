// Measurement, not a gate: does a bare init run its wizard in a real pseudo
// terminal? Shares its registry with measure-pair.mjs. (There: do the installed context and tasks programs find
// and start each other after a real `npm install -g`, under every set of
// names?) The scope @opum-ai comes from a local registry that serves the
// stored candidate tarballs; every other package comes from the public npm.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const opt = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const modules = opt("--modules"), core = opt("--core"), out = opt("--out") ?? "pair-record.json";
const win = process.platform === "win32";
const nodeDir = dirname(process.execPath);
const npmCli = opt("--npm-cli") ?? [join(nodeDir, "node_modules/npm/bin/npm-cli.js"), join(nodeDir, "../lib/node_modules/npm/bin/npm-cli.js")].find(existsSync);
const tarExe = win ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";

const packages = new Map();
const addTarball = (dir, file) => {
  const got = spawnSync(tarExe, ["-xOzf", file, "package/package.json"], { cwd: dir, encoding: "utf8" });
  const manifest = JSON.parse(got.stdout);
  const bytes = readFileSync(join(dir, file));
  packages.set(manifest.name, { manifest, bytes, file, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` });
};
for (const file of readdirSync(modules).filter((f) => f.endsWith(".tgz")).sort()) addTarball(modules, file);
if (core) addTarball(dirname(core), core.split(/[\\/]/).pop());
for (const need of ["context", "tasks", "lore", "quest"]) if (!packages.has(`@opum-ai/${need}`)) { console.error(`NOT RUN no tarball of @opum-ai/${need}`); process.exit(3); }

const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const tar = /^\/-\/(.+\.tgz)$/.exec(path);
  if (tar) {
    const hit = [...packages.values()].find((p) => p.file === tar[1]);
    if (hit) return res.end(hit.bytes);
  }
  const p = packages.get(path.slice(1));
  if (!p) { res.statusCode = 404; return res.end("{}"); }
  const v = p.manifest.version;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ name: p.manifest.name, "dist-tags": { latest: v }, versions: { [v]: { ...p.manifest, dist: { tarball: `${origin}/-/${p.file}`, integrity: p.integrity } } } }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;


import { createRequire } from "node:module";
import { chmodSync } from "node:fs";
const pty = createRequire(join(opt("--pty"), "package.json"))("node-pty");
const only = opt("--only");
const rows = [];
const root = realpathSync(mkdtempSync(join(tmpdir(), "wizard ")));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// ConPTY writes runs of blanks as cursor moves.
const plain = (s) => s.replace(/\x1b\[(\d*)C/g, (_, n) => " ".repeat(Number(n || 1))).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b[=>()][0-9A-B]?/g, "").replace(/\r/g, "");
const execp = (command, args, options) => new Promise((resolve) => {
  const child = spawn(command, args, options);
  let text = "", done = false;
  const end = (status) => { if (!done) { done = true; resolve({ status, text }); } };
  child.stdout?.on("data", (d) => { text += d; });
  child.stderr?.on("data", (d) => { text += d; });
  child.on("error", (e) => { text += e; end(null); });
  child.on("close", end);
  if (options.limit) setTimeout(() => { if (!done) { text += "\nHUNG"; child.kill("SIGKILL"); end("HUNG"); } }, options.limit).unref();
});

// Stand-ins, so that the choice of agents is offered; nothing starts them for work.
const agents = join(root, "agents");
mkdirSync(agents);
for (const name of ["claude", "codex"]) {
  if (win) writeFileSync(join(agents, `${name}.cmd`), "@echo 1.0.0\r\n");
  else { writeFileSync(join(agents, name), "#!/bin/sh\necho 1.0.0\n"); chmodSync(join(agents, name), 0o755); }
}
// Driver control: the same program with a pipe instead of the terminal as input.
const noTerm = join(root, "no-terminal.cjs");
writeFileSync(noTerm, 'const c=require("child_process").spawn(process.argv.slice(2).join(" "),{shell:true,stdio:["pipe","inherit","inherit"]});c.on("close",s=>process.exit(s));');

// The forms these programs really have on Windows: npm's three files for codex,
// and one program file claude.exe (here a copy of a system program that answers).
const real = join(root, "agents-real");
mkdirSync(real);
if (win) {
  const lib = join(real, "node_modules", "@openai", "codex", "bin");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "codex.js"), '#!/usr/bin/env node\nconsole.log("codex-cli 1.0.0");\n');
  writeFileSync(join(real, "codex.cmd"), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  writeFileSync(join(real, "codex"), '#!/bin/sh\nexec node "$(dirname "$0")/node_modules/@openai/codex/bin/codex.js" "$@"\n');
  writeFileSync(join(real, "codex.ps1"), '& node "$PSScriptRoot/node_modules/@openai/codex/bin/codex.js" $args\r\nexit $LASTEXITCODE\r\n');
  writeFileSync(join(real, "claude.exe"), readFileSync(join(process.env.SystemRoot, "System32", "whoami.exe")));
} else {
  for (const name of ["claude", "codex"]) { writeFileSync(join(real, name), "#!/bin/sh\necho 1.0.0\n"); chmodSync(join(real, name), 0o755); }
}

const systemPath = win
  ? [join(process.env.SystemRoot, "System32"), process.env.SystemRoot, join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0"), "C:\\Program Files\\PowerShell\\7", "C:\\Program Files\\Git\\cmd"]
  : ["/usr/bin", "/bin"];
async function install(name, specs) {
  const base = join(root, name), prefix = join(base, "prefix"), home = join(base, "home");
  for (const d of [prefix, home]) mkdirSync(d, { recursive: true });
  const rc = join(base, "npmrc");
  writeFileSync(rc, `@opum-ai:registry=${origin}/\nprefix=${prefix}\ncache=${join(base, "cache")}\nupdate-notifier=false\nfund=false\naudit=false\n`);
  const env = {};
  for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "SystemDrive", "windir", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "ProgramFiles", "ProgramData", "PSModulePath"]) if (process.env[k]) env[k] = process.env[k];
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), LOCALAPPDATA: join(home, "Local"), TERM: "xterm-256color", PATH: [win ? prefix : join(prefix, "bin"), process.argv.includes("--agents-only") ? "@AGENTS@" : agents, opt("--node-dir") ?? nodeDir, ...systemPath].join(delimiter), NPM_CONFIG_USERCONFIG: rc });
  for (const d of [env.APPDATA, env.LOCALAPPDATA]) mkdirSync(d, { recursive: true });
  const r = await execp(process.execPath, [npmCli, "install", "-g", ...specs], { cwd: base, env });
  if (r.status !== 0) throw new Error(`NOT RUN npm install -g ${specs.join(" ")}: ${r.text}`);
  return { env, base };
}
let count = 0;
async function repoFor(set, before) {
  const repo = join(set.base, `repo-${++count}`);
  mkdirSync(repo);
  await execp("git", ["init", "-q", "."], { cwd: repo, env: set.env });
  if (before) { const r = await execp(before, [], { cwd: repo, env: set.env, shell: true }); if (r.status !== 0) throw new Error(`NOT RUN ${before}: ${r.text}`); }
  return repo;
}
const SHELLS = win
  ? { pwsh7: ["pwsh.exe", ["-NoLogo", "-NoProfile"]], powershell51: ["powershell.exe", ["-NoLogo", "-NoProfile"]], cmd: ["cmd.exe", []], "git-bash-in-conpty": ["C:\\Program Files\\Git\\bin\\bash.exe", ["--noprofile", "--norc", "-i"]] }
  : { sh: ["/bin/sh", []] };

/** Runs one line in one shell; steps are [text to wait for, keys to send]. */
async function drive(set, repo, shellName, line, steps) {
  const [file, args] = SHELLS[shellName];
  const term = pty.spawn(file, args, { cwd: repo, cols: 170, rows: 60, env: set.env });
  let all = "", mark = 0, exited = null;
  term.onData((d) => { all += d; });
  term.onExit((e) => { exited = e; });
  const until = async (text, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (plain(all.slice(mark)).includes(text)) return true;
      if (exited) return false;
      await wait(100);
    }
    return false;
  };
  const seen = [];
  const say = async (keys) => { for (const k of keys) { term.write(k); await wait(250); } };
  // The shell itself is ready when it answers a sum.
  let ready = false;
  for (let i = 0; i < 6 && !ready; i++) { term.write("node -p 1000+11\r"); ready = await until("1011", 8000); }
  if (!ready) { try { term.kill(); } catch {} return { ok: false, fault: "NOT RUN: the shell did not answer", screen: plain(all) }; }
  await wait(400); mark = all.length;
  term.write(`${line}\r`);
  let fault = null;
  for (const [text, keys] of steps) {
    if (!(await until(text, 90000))) { fault = `did not show "${text}"`; break; }
    seen.push(text);
    await wait(400); mark = all.length;
    await say(keys);
  }
  await wait(1500);
  // Afterwards the same terminal must take input: a new sum, and a line that is erased and typed again.
  mark = all.length;
  term.write("node -p 1000+4x\x7f2\r");
  const alive = await until("1042", 15000);
  if (!alive) fault = `${fault ? `${fault}; ` : ""}the terminal did not take input afterwards`;
  const screen = plain(all);
  try { term.kill(); } catch {}
  return { ok: fault === null, fault, screen, seen };
}
const UP = "\x1b[A", DOWN = "\x1b[B", SPACE = " ", ENTER = "\r";
// CLAUDE.md is the first entry, AGENTS.md the second. Up and down again proves both arrows.
const CHOOSE = ["Select instruction files", [SPACE, DOWN, UP, DOWN, SPACE, ENTER]];
const TASKS = [["Project name", [ENTER]], ["Task ID prefix", ["T", "S", "T", ENTER]], CHOOSE];
const CONTEXT = [["Which tracker backend", [ENTER]], CHOOSE, ["Scaffold a downstream docs site", [ENTER]], ["Also scaffold an Obsidian", [ENTER]]];
const has = (repo, file, text) => { const p = join(repo, file); return existsSync(p) && (text === undefined || readFileSync(p, "utf8").includes(text)); };
const files = (repo, product) => {
  const skill = product === "tasks" ? "tasks" : "context";
  const agentsSkills = existsSync(join(repo, ".agents/skills")) ? readdirSync(join(repo, ".agents/skills")) : [];
  const claudeSkills = existsSync(join(repo, ".claude/skills")) ? readdirSync(join(repo, ".claude/skills")) : [];
  return { agentsMd: has(repo, "AGENTS.md"), claudeMd: has(repo, "CLAUDE.md"), agentsSkills, claudeSkills, config: has(repo, `.opum/${skill}/${product === "tasks" ? "workspace" : "config"}.toml`), prefix: product === "tasks" ? has(repo, ".opum/tasks/workspace.toml", "TST") : null };
};
function report(row) {
  rows.push(row);
  console.log(`${row.pass ? "PASS" : "FAIL"} [${row.shell}] ${row.command} | ${row.case} | ${row.fault ?? "ok"}${row.files ? ` | ${JSON.stringify(row.files)}` : ""}`);
  if (!row.pass) console.log(`--- screen\n${(row.screen ?? "").slice(-2500)}\n---`);
}

const sets = [
  ["new", ["@opum-ai/context", "@opum-ai/tasks"], "opum-context", "opum-tasks"],
  ["old", ["@opum-ai/lore", "@opum-ai/quest"], "lore", "quest"],
  ...(core ? [["opum", ["@opum-ai/core", "@opum-ai/context", "@opum-ai/tasks"], "opum context", "opum tasks"]] : []),
].filter(([n]) => !only || only === n);
const agentsOnly = process.argv.includes("--agents-only");
if (process.argv.includes("--diagnose")) {
  const set = await install("diagnose", ["@opum-ai/context", "@opum-ai/tasks"]);
  const modulesDir = win ? join(set.base, "prefix", "node_modules") : join(set.base, "prefix", "lib", "node_modules");
  const find = (dir, name) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) { const f = find(p, name); if (f) return f; } else if (e.name === name) return p; } return null; };
  const native = find(join(modulesDir, "@opum-ai", "context"), win ? "opum-context.exe" : "opum-context");
  const script = join(modulesDir, "@opum-ai", "context", "bin", "opum-context.cjs");
  const trial = join(dirname(script), "trial.cjs");
  const text = readFileSync(script, "utf8");
  const start = text.indexOf("function spawnWindowsBinary(binaryPath) {");
  const patched = text.replace('stdio: ["inherit", "pipe", "pipe"],', 'stdio: process.stdout.isTTY && process.stderr.isTTY ? "inherit" : ["inherit", "pipe", "pipe"],')
    .replace("child.stdout.pipe(process.stdout);", "child.stdout?.pipe(process.stdout);").replace("child.stderr.pipe(process.stderr);", "child.stderr?.pipe(process.stderr);");
  if (start < 0 || patched === text) throw new Error("NOT RUN: the start script has another form");
  writeFileSync(trial, patched);
  const before = "opum-tasks init --name T --task-id-prefix TST --skill-source none";
  for (const shell of Object.keys(SHELLS)) {
    const call = shell.startsWith("p") ? "& " : "";
    for (const [label, line] of [["program file itself", `${call}"${native}" init`], ["trial start script", `node "${trial}" init`]]) {
      for (const [kase, steps] of [["wizard", CONTEXT], ["Ctrl+C in the choice", [CONTEXT[0], [CHOOSE[0], [SPACE, "\x03"]]]]]) {
        const repo = await repoFor(set, before);
        const r = await drive(set, repo, shell, line, steps);
        const f = files(repo, "context");
        const right = kase === "wizard" ? f.agentsMd && f.claudeMd : !f.agentsMd && !f.config;
        report({ shell, command: label, case: kase, pass: r.ok && right, fault: r.fault ?? (right ? null : "files"), files: f, screen: r.screen });
      }
    }
  }
  // Redirected output must stay complete with the trial script.
  const repo = await repoFor(set, before);
  await execp("opum-context init --yes --tracker quest", [], { cwd: repo, env: set.env, shell: true });
  const sizes = {};
  for (const [label, cmd] of [["shipped", "opum-context"], ["trial", `node "${trial}"`]]) {
    const r = await execp(`${cmd} --help > out-${label}.txt 2> err-${label}.txt`, [], { cwd: repo, env: set.env, shell: true });
    sizes[label] = [r.status, readFileSync(join(repo, `out-${label}.txt`)).length];
  }
  report({ shell: "redirected", command: "--help > file", case: "same output as shipped", pass: sizes.shipped[1] > 500 && sizes.shipped.join() === sizes.trial.join(), fault: JSON.stringify(sizes), screen: "" });
  server.close();
  const bad = rows.filter((r) => !r.pass).length;
  writeFileSync(out, JSON.stringify(rows, null, 2));
  console.log(`${bad === 0 ? "ALL AS EXPECTED" : `${bad} NOT AS EXPECTED`}: ${rows.length} rows`);
  process.exit(bad === 0 ? 0 : 1);
}
const questions = (screen) => ["Project name", "Task ID prefix", "Which tracker backend", "Select instruction files", "CLAUDE.md", "AGENTS.md", "GEMINI.md", "Scaffold a downstream docs site", "Also scaffold an Obsidian"].filter((q) => screen.includes(q));
const swap = (set, dir) => ({ ...set, env: { ...set.env, PATH: set.env.PATH.split(delimiter).flatMap((p) => (p === "@AGENTS@" ? (dir ? [dir] : []) : [p])).join(delimiter) } });
for (const [name, specs, ctx, tsk] of agentsOnly ? sets : []) {
  const base = await install(name, specs);
  const before = `${tsk} init --name T --task-id-prefix TST --skill-source none`;
  const none = swap(base, null), found = swap(base, real);
  for (const shell of Object.keys(SHELLS)) {
    // 1. No agent program on PATH: what is asked, and what is said?
    let repo = await repoFor(none, null);
    let r = await drive(none, repo, shell, `${tsk} init`, TASKS);
    report({ shell, command: `${tsk} init`, case: "no agent program on PATH", pass: r.ok, fault: r.fault, files: { questions: questions(r.screen), ...files(repo, "tasks") }, screen: r.screen });
    repo = await repoFor(none, before);
    r = await drive(none, repo, shell, `${ctx} init`, CONTEXT.filter((x) => x !== CHOOSE));
    report({ shell, command: `${ctx} init`, case: "no agent program on PATH", pass: r.ok, fault: r.fault, files: { questions: questions(r.screen), ...files(repo, "context") }, screen: r.screen });
    console.log(`SCREEN [${shell}] ${ctx} init, no agent program:\n${r.screen.slice(r.screen.lastIndexOf(`${ctx} init`)).slice(0, 2600)}\nEND SCREEN`);
    // 2. The programs in their real forms.
    repo = await repoFor(found, before);
    r = await drive(found, repo, shell, `${ctx} init`, CONTEXT);
    const f = files(repo, "context");
    report({ shell, command: `${ctx} init`, case: "codex.cmd and claude.exe on PATH", pass: r.ok && f.agentsMd && f.claudeMd, fault: r.fault, files: { questions: questions(r.screen), ...f }, screen: r.screen });
  }
  // Every flag of the known-issue text, with nothing on PATH.
  for (const [product, line, pre, want] of [
    ["context", `${ctx} init --yes --tracker quest --codex`, before, ["AGENTS.md"]], ["context", `${ctx} init --yes --tracker quest --claude`, before, ["CLAUDE.md"]], ["context", `${ctx} init --yes --tracker quest --codex --claude`, before, ["AGENTS.md", "CLAUDE.md"]],
    ["tasks", `${tsk} init --name T --task-id-prefix TST --agent-instructions --target codex`, null, ["AGENTS.md"]], ["tasks", `${tsk} init --name T --task-id-prefix TST --agent-instructions --target claude`, null, ["CLAUDE.md"]],
  ]) {
    const repo = await repoFor(none, pre);
    const r = await execp(line, [], { cwd: repo, env: none.env, shell: true, limit: 60000 });
    const f = files(repo, product);
    const ok = r.status === 0 && ["AGENTS.md", "CLAUDE.md"].every((x) => (x === "AGENTS.md" ? f.agentsMd : f.claudeMd) === want.includes(x)) && (!want.includes("AGENTS.md") || f.agentsSkills.length > 0) && (!want.includes("CLAUDE.md") || f.claudeSkills.length > 0);
    report({ shell: "flags", command: line, case: "nothing on PATH", pass: ok, fault: ok ? null : `exit ${r.status}`, files: f, screen: r.text });
  }
}
for (const [name, specs, ctx, tsk] of agentsOnly ? [] : sets) {
  const set = await install(name, specs);
  const before = `${tsk} init --name T --task-id-prefix TST --skill-source none`;
  for (const shell of Object.keys(SHELLS)) {
    for (const [product, bin, steps, pre] of [["tasks", tsk, TASKS, null], ["context", ctx, CONTEXT, before]].filter(([p]) => p === "tasks" || !process.argv.includes("--tasks-only"))) {
      const command = `${bin} init`;
      let repo = await repoFor(set, pre);
      let r = await drive(set, repo, shell, command, steps);
      let f = files(repo, product);
      const good = f.agentsMd && f.claudeMd && f.config && f.agentsSkills.length > 0 && f.prefix !== false;
      report({ shell, command, case: "wizard, both agents chosen", pass: r.ok && good, fault: r.fault ?? (good ? null : "files are missing"), files: f, screen: r.screen });
      // Ctrl+C in the choice, then in the first question.
      const at = steps.findIndex((s) => s === CHOOSE);
      for (const [label, some] of [["Ctrl+C in the choice", [...steps.slice(0, at), [CHOOSE[0], [SPACE, "\x03"]]]], ["Ctrl+C in the first question", [[steps[0][0], ["\x03"]]]]]) {
        repo = await repoFor(set, pre);
        r = await drive(set, repo, shell, command, some);
        f = files(repo, product);
        const clean = !f.agentsMd && !f.claudeMd && !f.config && f.agentsSkills.length === 0;
        report({ shell, command, case: label, pass: r.ok && clean, fault: r.fault ?? (clean ? null : "files were written"), files: f, screen: r.screen });
      }
    }
    // The driver must see a wizard that does not come.
    const repo = await repoFor(set, null);
    const r = await drive(set, repo, shell, `node "${noTerm}" ${tsk} init`, TASKS);
    const caught = !r.ok && /did not show "Project name"/.test(r.fault ?? "") && !/did not take input/.test(r.fault ?? "");
    report({ shell, command: `${tsk} init without a terminal as input`, case: "driver control: must be seen as no wizard", pass: caught, fault: caught ? null : `driver said ${r.fault ?? "ok"}`, screen: r.screen });
  }
  // Without any terminal: the notice with the flags, and no waiting. Standard input stays open.
  for (const [product, bin, pre] of [["tasks", tsk, null], ["context", ctx, before]]) {
    const repo = await repoFor(set, pre);
    const r = await execp(`${bin} init`, [], { cwd: repo, env: set.env, shell: true, limit: 30000 });
    const named = product === "tasks" ? /--agent-instructions/ : /--(claude|codex|yes|agents)/;
    report({ shell: "no terminal", command: `${bin} init`, case: "notice names the flags, does not hang", pass: r.status === 0 && named.test(r.text), fault: r.status === 0 ? (named.test(r.text) ? null : "no notice") : `exit ${r.status}`, screen: r.text });
  }
}
server.close();
writeFileSync(out, JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version, rows }, null, 2));
const failed = rows.filter((r) => !r.pass).length;
console.log(`${failed === 0 ? "ALL AS EXPECTED" : `${failed} NOT AS EXPECTED`}: ${rows.length} rows, ${process.platform}-${process.arch}, node ${process.version}`);
process.exit(failed === 0 ? 0 : 1);
