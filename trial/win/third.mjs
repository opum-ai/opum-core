// Measurement only, never merges. Ctrl-C with harder children, and what a script leaves in the window.
import { join } from "node:path";
import { PS51, base, file, marked, run, say, serve, shells, sleep, sys, tail, terminal, T } from "./lib.mjs";

const node = process.execPath;
const cmdExe = join(sys, "System32", "cmd.exe");
file("leaf.cjs", `
if (process.argv[2] === "deaf") process.on("SIGINT", () => console.log("LEAF_IGNORES"));
else process.on("SIGINT", () => { console.log("LEAF_SIGINT"); process.exit(130); });
console.log("CHILD_UP");
setTimeout(() => {}, 90000);
`);
file("start.cmd", `@ECHO off\r\n"${node}" "%~dp0\\leaf.cjs" %*\r\n`);
file("inst.cjs", `
const cp = require("node:child_process");
const [kind, tag] = process.argv.slice(2);
let hit = false, rl;
process.on("SIGINT", () => { hit = true; console.log("HANDLER"); if (kind === "deaf") setTimeout(() => end("HANDLER_GAVE_UP"), 3000); });
if (kind === "readline") {
  rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => { hit = true; console.log("RL_SIGINT"); setTimeout(() => end("CHILD_STILL_RUNNING"), 4000); });
}
const leafArgs = ["x", "MARK-" + tag];
if (kind === "deaf") leafArgs[0] = "deaf";
const c = kind === "cmd"
  ? cp.spawn(${JSON.stringify(cmdExe)}, ["/d", "/s", "/c", '""' + __dirname + '\\\\start.cmd" x MARK-' + tag + '"'], { stdio: ["ignore", "inherit", "inherit"], windowsVerbatimArguments: true })
  : cp.spawn(process.execPath, [__dirname + "/leaf.cjs", ...leafArgs], { stdio: ["ignore", "inherit", "inherit"] });
c.on("exit", (code) => end("CHILD_EXIT=" + code));
function end(why) { console.log("LAST_TEXT " + why + " hit=" + hit); process.exit(hit ? 130 : 0); }
`);
const sealed = `$opts = $args
& {
function Install-Opum { Write-Host "ran args=$($args.Count)" }
Install-Opum @opts
}`;
const inner = `& {
$opts = $args
function Install-Opum { Write-Host "ran args=$($args.Count)" }
Install-Opum @opts
} @args`;
const routes = { "/sealed.ps1": { body: sealed }, "/inner.ps1": { body: inner } };
const kinds = ["cmd", "readline", "deaf"];
for (const k of kinds) routes[`/${k}.ps1`] = { body: `& '${node}' '${T}\\inst.cjs' ${k} $env:TAG\nWrite-Host "AFTER_NODE=$LASTEXITCODE"\n` };
file("ask.cjs", `
const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
rl.on("SIGINT", () => { console.log("NODE_SIGINT"); process.exit(130); });
rl.question("NQ_A? ", () => {});
`);
routes["/node.ps1"] = { body: `& '${node}' '${T}\\ask.cjs'\nWrite-Host "AFTER_NODE=$LASTEXITCODE"; if ($LASTEXITCODE) { throw "setup ended with $LASTEXITCODE" }\n` };
const url = await serve(routes);
const irm = (p) => `irm ${url}${p} | iex`;
await marked("warm-up");
for (const [sh, exe] of shells) await run(exe, [...base, "-Command", "1"], { timeout: 180000 });

for (const [sh, exe] of shells) {
  for (const kind of kinds) {
    const tag = sh + kind;
    const t = terminal(exe, [...base, "-NoExit", "-ExecutionPolicy", "Bypass"], { env: { ...process.env, TAG: tag } });
    await t.wait(/PS .*>/, 90000);
    t.send(irm(`/${kind}.ps1`) + "\r");
    const up = await t.wait(/CHILD_UP/, 90000);
    const before = await marked(`MARK-${tag}`);
    t.send("\x03");
    await sleep(8000);
    const after = await marked(`MARK-${tag}`);
    const prompt = /Terminate batch job/i.test(t.out);
    t.send('Write-Host "ALIVE_RC=$LASTEXITCODE."\r');
    const alive = await t.wait(/ALIVE_RC=-?\d*\./, 15000);
    say("Q2", `${sh} child=${kind} up=${up} before=${before.length} after=${after.length} batchPrompt=${prompt} alive=${alive}`, `${after.join(",")} :: ${tail(t.out, 380)}`);
    t.kill();
    for (const p of await marked(`MARK-${tag}`)) await run(join(sys, "System32", "taskkill.exe"), ["/T", "/F", "/PID", p.split(":")[1]]);
  }
  for (const form of ["sealed", "inner"]) {
    for (const [how, line] of [["irm-iex", irm(`/${form}.ps1`)], ["scriptblock", `& ([scriptblock]::Create((irm ${url}/${form}.ps1))) --yes b`]]) {
      const r = await run(exe, [...base, "-ExecutionPolicy", "Bypass", "-Command", `${line}; Write-Host "LEFT=[$(Test-Path variable:opts)] FN=[$(Test-Path function:Install-Opum)]"`]);
      say("Q8", `${sh} ${form} ${how} exit=${r.code}`, tail(r.out, 160));
    }
  }
  const t = terminal(exe, [...base, "-ExecutionPolicy", "Bypass", "-Command", irm("/node.ps1")]);
  const up = await t.wait(/NQ_A\?/, 90000);
  await sleep(1000); t.send("\x03");
  say("Q2", `${sh} node-question command-mode up=${up} exit=${await t.exit()}`, tail(t.out, 300)); t.kill();
}
process.exit(0);
