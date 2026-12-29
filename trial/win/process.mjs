// Measurement only, never merges. Questions 3 and 4.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PS7, base, file, marked, run, say, shells, sleep, sys, tail, T } from "./lib.mjs";

const node = process.execPath;
const taskkill = join(sys, "System32", "taskkill.exe");
const cmdExe = join(sys, "System32", "cmd.exe");
const sleeper = file("sleeper.cjs", `setTimeout(() => {}, 60000);`);
// top (node) -> one child -> leaf
const mid = file("mid.cjs", `
const cp = require("node:child_process");
const [kind, tag] = process.argv.slice(2);
const c = cp.spawn(process.execPath, [${JSON.stringify(sleeper)}, "MARK-" + tag + "-leaf"], { stdio: "inherit", detached: kind === "orphan" });
if (kind === "orphan") { c.unref(); process.exit(0); }
`);
const top = file("top.cjs", `
const cp = require("node:child_process");
const [kind, tag] = process.argv.slice(2);
cp.spawn(process.execPath, [${JSON.stringify(mid)}, kind, tag], { stdio: "ignore", detached: kind === "orphan" });
setTimeout(() => {}, 60000);
`);

async function tree(shape, how, tag) {
  const leaf = ["MARK-" + tag + "-leaf"];
  const [exe, args] = {
    "node-child": [node, [mid, "plain", tag]],
    "cmd-child-grandchild": [cmdExe, ["/d", "/c", node, mid, "plain", tag]],
    orphan: [node, [top, "orphan", tag]],
  }[shape];
  const c = spawn(exe, args, { cwd: T, stdio: ["ignore", "pipe", "pipe"] });
  c.stdout.resume(); c.stderr.resume();
  const started = Date.now();
  let exit, close;
  c.on("exit", (code) => (exit = { code, ms: Date.now() - started }));
  c.on("close", () => (close = { ms: Date.now() - started }));
  await sleep(3000);
  const before = await marked(`MARK-${tag}`);
  const limitAt = Date.now() - started;
  let killer = "";
  if (how === "kill") c.kill();
  else {
    const r = await run(taskkill, ["/T", "/F", "/PID", String(c.pid)]);
    killer = `taskkill exit=${r.code} ${tail(r.out, 160)}`;
  }
  await sleep(2500);
  const after = await marked(`MARK-${tag}`);
  say("Q3", `${shape} ${how} before=${before.length} after=${after.length} limitAt=${limitAt}ms exit=${JSON.stringify(exit)} close=${JSON.stringify(close)}`, `${after.join(",")} ${killer}`);
  for (const p of after) await run(taskkill, ["/F", "/PID", p.split(":")[1]]);
}
let n = 0;
for (const shape of ["node-child", "cmd-child-grandchild", "orphan"])
  for (const how of ["kill", "taskkill"]) await tree(shape, how, `t${n++}x`);
const gone = await run(taskkill, ["/T", "/F", "/PID", "999999"]);
say("Q3", `taskkill on a missing pid exit=${gone.code}`, tail(gone.out, 160));

// Q4
const core = await import(pathToFileURL(resolve("dist/launcher/presence.js")).href);
say("Q4", "core commit", execFileSync("git", ["rev-parse", "HEAD"]).toString().trim());
const prefix = join(T, "np (x) & co");
const npmCli = join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
const env = { ...process.env, npm_config_prefix: prefix, npm_config_cache: join(T, "cache"), npm_config_userconfig: file("npmrc", "") };
const root = (await run(node, [npmCli, "root", "-g"], { env })).out.trim();
say("Q4", "npm and global folder before the first install", `${npmCli} -> ${root}`);
if (!root.toLowerCase().startsWith(T.toLowerCase())) { say("Q4", "STOP", "global folder is not temporary"); process.exit(1); }
mkdirSync(join(T, "fake"), { recursive: true });
file("fake/package.json", JSON.stringify({ name: "fake-agent", version: "1.0.0", bin: { "fake-agent": "cli.js" } }));
file("fake/cli.js", `#!/usr/bin/env node\nconsole.log("ARGV=" + JSON.stringify(process.argv.slice(2)));\n`);
let r = await run(node, [npmCli, "install", "-g", "--no-audit", "--no-fund", join(T, "fake"), "@anthropic-ai/claude-code", "@openai/codex"], { env, timeout: 240000 });
say("Q4", `install fake, claude-code, codex exit=${r.code}`, tail(r.out, 300));

mkdirSync(join(T, "exe dir"), { recursive: true });
const exe = join(T, "exe dir", "tool.exe");
copyFileSync(node, exe);
const toExe = file("exe dir/toexe.cmd", `@ECHO off\r\n"%~dp0\\tool.exe" %*\r\n`);
const cases = [
  ["npm.cmd of Node", join(dirname(node), "npm.cmd"), ["--version"]],
  ["fake-agent.cmd", join(prefix, "fake-agent.cmd"), ["plugin", "install", "test-skills@opum"]],
  ["claude.cmd", join(prefix, "claude.cmd"), ["--version"]],
  ["codex.cmd", join(prefix, "codex.cmd"), ["--version"]],
  ["cmd to exe", toExe, ["-p", "process.argv.length"]],
  ["exe", exe, ["--version"]],
  ["cmd to exe, unsafe argument", toExe, ["-e", "console.log(1 & 2)"]],
];
for (const [name, path, args] of cases) {
  if (!existsSync(path)) { say("Q4", `${name} missing`, path); continue; }
  if (/\.cmd$/i.test(path)) say("Q4", `${name} body`, tail(readFileSync(path, "utf8"), 350));
  try {
    const p = core.planLaunch(path, args);
    r = await run(p.file, p.argv, { windowsVerbatimArguments: p.windowsVerbatimArguments, timeout: 60000 });
    say("Q4", `${name} exit=${r.code}`, `plan=${p.file} ${JSON.stringify(p.argv)} out=${tail(r.out, 200)}`);
  } catch (e) { say("Q4", `${name} refused`, `${e.name}: ${e.message}`); }
}
// Execution policy. PATH holds the prefix, so fake-agent.ps1 and npm.ps1 are there.
const penv = { ...env, PATH: `${prefix};${process.env.PATH}` };
delete penv.PSExecutionPolicyPreference;
delete penv.PSModulePath;
for (const [sh, ps] of shells)
  for (const policy of ["Bypass", "Restricted", "AllSigned"]) {
    const go = async (label, command) => {
      const x = await run(ps, [...base, "-NonInteractive", "-ExecutionPolicy", policy, "-Command", command], { env: penv, input: "" });
      say("Q4", `${sh} ${policy} ${label} exit=${x.code}`, tail(x.out, 260));
    };
    await go("policy list", "(Get-ExecutionPolicy -List | ForEach-Object { \"$($_.Scope)=$($_.ExecutionPolicy)\" }) -join ' '");
    await go("npm resolves to", "(Get-Command npm).Source; (Get-Command fake-agent).Source");
    await go("npm", "npm --version");
    await go("npm.cmd", "npm.cmd --version");
    await go("fake-agent", "fake-agent a");
    await go("fake-agent.cmd", "fake-agent.cmd a");
    await go("iex text", "iex 'function f { \"IEX_RAN\" }; f'");
  }
