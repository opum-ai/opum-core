// Measurement only, never merges. Questions 1, 2, 5, 8.
import { base, file, marked, run, say, serve, shells, sleep, tail, terminal, T } from "./lib.mjs";

const node = process.execPath;
file("ask.cjs", `
const readline = require("node:readline");
console.log("NODETTY=" + !!process.stdin.isTTY + "/" + !!process.stdout.isTTY);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("SIGINT", () => { console.log("NODE_SIGINT"); rl.close(); process.exit(130); });
rl.on("close", () => { if (!done) { console.log("NODE_CLOSED_EARLY"); process.exit(3); } });
let done = false;
rl.question("NQ_A? ", (a) => rl.question("NQ_B? ", (b) => { done = true; console.log("NANS=[" + a + "][" + b + "]"); rl.close(); }));
`);
file("sleeper.cjs", `setTimeout(() => {}, 60000);`);
file("child.cjs", `
const { spawn } = require("node:child_process");
spawn(process.execPath, [__dirname + "/sleeper.cjs", "MARK-" + process.argv[2] + "-grand"], { stdio: "ignore" });
process.on("SIGINT", () => { console.log("CHILD_SIGINT"); process.exit(130); });
console.log("CHILD_UP");
setTimeout(() => console.log("CHILD_DONE"), 20000);
`);
file("inst.cjs", `
const cp = require("node:child_process");
const [mode, tag] = process.argv.slice(2);
let hit = false;
process.on("SIGINT", () => { hit = true; console.log("HANDLER"); });
if (mode === "readline-first") {
  const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
  rl.question("NQ_GO? ", () => { rl.close(); start(); });
} else start();
function end() { console.log("LAST_TEXT hit=" + hit); process.exit(hit ? 130 : 0); }
function start() {
  const args = [__dirname + "/child.cjs", tag, "MARK-" + tag + "-child"];
  if (mode === "sync") { const r = cp.spawnSync(process.execPath, args, { stdio: ["ignore", "inherit", "inherit"] }); console.log("SYNC_RETURNED status=" + r.status + " signal=" + r.signal + " hit=" + hit); setImmediate(end); return; }
  const c = cp.spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit"] });
  c.on("exit", (code, sig) => { console.log("CHILD_EXIT code=" + code + " sig=" + sig); end(); });
}
`);
const q = (s) => `& '${node}' '${T}\\${s}'`;
const routes = {
  "/q1.ps1": { body: `Write-Host "REDIR=$([Console]::IsInputRedirected)/OUT=$([Console]::IsOutputRedirected)"
$a = Read-Host 'PQ_A'
$b = Read-Host 'PQ_B'
Write-Host "PANS=[$a][$b]"
${q("ask.cjs")}
Write-Host "NODERC=$LASTEXITCODE"
` },
  "/ask.ps1": { body: `$a = Read-Host 'PQ_A'\nWrite-Host "AFTER_QUESTION=[$a]"\n` },
  "/node.ps1": { body: `${q("ask.cjs")}\nWrite-Host "AFTER_NODE=$LASTEXITCODE"\n` },
};
for (const mode of ["async", "sync", "readline-first"])
  routes[`/inst-${mode}.ps1`] = { body: `try { & '${node}' '${T}\\inst.cjs' ${mode} $env:TAG; Write-Host "AFTER_NODE=$LASTEXITCODE" } finally { Write-Host "FINALLY" }\n` };

const opts = (end) => `function Install-Opum {
  $got = @($args | ForEach-Object { if ($_ -is [array]) { $_ -join ',' } else { "$_" } })
  Write-Host "GOT=$($got -join ' ; ') COUNT=$($got.Count)"
  & '${node}' -e "process.exit(7)"
  ${end}
}
Install-Opum @args
`;
const ends = {
  plain: `Write-Host "FAILED rc=$LASTEXITCODE"`,
  local: `$LASTEXITCODE = 5`,
  global: `$global:LASTEXITCODE = 5`,
  throw: `throw 'setup failed'`,
  exit: `exit 7`,
  strict: `$ErrorActionPreference = 'Stop'; Write-Host 'PREF_SET'`,
};
for (const [k, v] of Object.entries(ends)) routes[`/end-${k}.ps1`] = { body: opts(v) };

const uni = `$s = 'a` + "\u00b7" + `b'\nWrite-Host ("CODES=" + (([int[]][char[]]$s) -join ','))\n`;
routes["/t-utf8.ps1"] = { body: uni };
routes["/t-nocharset.ps1"] = { body: uni, type: "text/plain" };
routes["/t-octet.ps1"] = { body: uni, type: "application/octet-stream" };
routes["/t-bom.ps1"] = { body: "\ufeff" + uni };

// Question 8: the body appends to a marker file.
const plainForm = `$ErrorActionPreference = 'Continue'
function Install-Opum {
  Add-Content -Path $env:MARKFILE -Value "ran args=$($args.Count)"
  Write-Host 'x'
}
Install-Opum @args`;
const braceForm = `& {\n${plainForm}\n} @args`;
const naive = `Add-Content -Path $env:MARKFILE -Value 'ran'\nWrite-Host 'x'`;
// Nothing may stand after the closing brace: options are read first.
const sealed = `$opts = $args
& {
${plainForm.replace("Install-Opum @args", "Install-Opum @opts")}
}`;
const forms = { naive, func: plainForm, brace: braceForm, sealed };
for (const [k, v] of Object.entries(forms)) {
  file(`${k}.txt`, v);
  const lines = v.split("\n");
  lines.forEach((_, i) => (routes[`/cut-${k}-${i + 1}.ps1`] = { body: lines.slice(0, i + 1).join("\n") }));
}
file("cuts.ps1", `param($name)
$text = [IO.File]::ReadAllText((Join-Path $PSScriptRoot "$name.txt"))
$ran = @()
for ($n = 1; $n -le $text.Length; $n++) {
  if (Test-Path $env:MARKFILE) { Remove-Item $env:MARKFILE }
  & { param($p) try { Invoke-Expression $p *> $null } catch { } } $text.Substring(0, $n)
  if (Test-Path $env:MARKFILE) { $last = ($text.Substring(0, $n) -split [char]10)[-1]; $ran += "$n<$last>" }
}
Write-Host "CHARS=$($text.Length) RANAT=$($ran.Count) :: $($ran -join ' ')"
`);

routes["/sealed.ps1"] = { body: sealed };
const url = await serve(routes);
const irm = (p) => `irm ${url}${p} | iex`;
const cmd = (p) => [...base, "-ExecutionPolicy", "Bypass", "-Command", p];

for (const [sh, exe] of shells) {
  // Q1
  let t = terminal(exe, cmd(irm("/q1.ps1")));
  if (await t.wait(/PQ_A/)) t.send("one\r");
  if (await t.wait(/PQ_B/)) t.send("two\r");
  if (await t.wait(/NQ_A\?/)) t.send("three\r");
  if (await t.wait(/NQ_B\?/)) t.send("four\r");
  say("Q1", `${sh} terminal exit=${await t.exit()}`, tail(t.out)); t.kill();
  t = terminal(exe, cmd(irm("/q1.ps1")));
  if (await t.wait(/PQ_A/)) { await sleep(500); t.send("one\rtwo\r"); }
  if (await t.wait(/NQ_A\?/)) t.send("three\rfour\r");
  say("Q1", `${sh} terminal typed-ahead exit=${await t.exit()}`, tail(t.out)); t.kill();
  let r = await run(exe, cmd(irm("/q1.ps1")), { input: "p1\r\np2\r\np3\r\np4\r\n", timeout: 40000 });
  say("Q1", `${sh} no-terminal piped-answers exit=${r.code}`, tail(r.out));
  r = await run(exe, cmd(irm("/q1.ps1")), { timeout: 40000 });
  say("Q1", `${sh} no-terminal closed-stdin exit=${r.code}`, tail(r.out));
  r = await run(exe, [...base, "-NonInteractive", "-Command", irm("/q1.ps1")], { timeout: 40000 });
  say("Q1", `${sh} no-terminal NonInteractive exit=${r.code}`, tail(r.out));

  // Q2: at a question, -Command and an open window.
  for (const [what, path, wait] of [["read-host", "/ask.ps1", /PQ_A/], ["node-readline", "/node.ps1", /NQ_A\?/]]) {
    t = terminal(exe, cmd(irm(path)));
    const up = await t.wait(wait);
    await sleep(700); t.send("\x03");
    say("Q2", `${sh} ${what} command-mode up=${up} exit=${await t.exit()}`, tail(t.out, 300)); t.kill();
    t = terminal(exe, [...base, "-NoExit", "-ExecutionPolicy", "Bypass"]);
    await t.wait(/PS .*>/);
    t.send(irm(path) + "\r");
    const up2 = await t.wait(wait);
    await sleep(700); t.send("\x03"); await sleep(3000);
    t.send('Write-Host "ALIVE_RC=$LASTEXITCODE"\r');
    const alive = await t.wait(/ALIVE_RC=-?\d*\s/, 10000);
    say("Q2", `${sh} ${what} window up=${up2} alive=${alive}`, tail(t.out, 300)); t.kill();
  }
  // Q2: during a running child program.
  for (const mode of ["async", "sync", "readline-first"]) {
    const tag = `${sh}${mode.replace("-", "")}`;
    t = terminal(exe, cmd(irm(`/inst-${mode}.ps1`)), { env: { ...process.env, TAG: tag } });
    if (mode === "readline-first" && (await t.wait(/NQ_GO\?/))) t.send("\r");
    const up = await t.wait(/CHILD_UP/);
    await sleep(1500);
    const before = await marked(`MARK-${tag}`);
    t.send("\x03");
    const code = await t.exit(30000);
    await sleep(2000);
    say("Q2", `${sh} child ${mode} up=${up} exit=${code} before=${before.length} after=${JSON.stringify(await marked(`MARK-${tag}`))}`, tail(t.out, 400)); t.kill();
  }

  // Q5
  const block = (p, a) => `& ([scriptblock]::Create((irm ${url}${p}))) ${a}`;
  const args = "--yes --products tasks,context";
  for (const k of Object.keys(ends)) {
    r = await run(exe, cmd(block(`/end-${k}.ps1`, args)));
    say("Q5", `${sh} end=${k} -Command scriptblock exit=${r.code}`, tail(r.out, 250));
    const f = file(`end-${k}.ps1`, opts(ends[k]));
    r = await run(exe, [...base, "-ExecutionPolicy", "Bypass", "-File", f, "--yes", "--products", "tasks,context"]);
    say("Q5", `${sh} end=${k} -File exit=${r.code}`, tail(r.out, 250));
    t = terminal(exe, [...base, "-NoExit", "-ExecutionPolicy", "Bypass"]);
    await t.wait(/PS .*>/);
    t.send(block(`/end-${k}.ps1`, args) + "\r");
    await t.wait(/COUNT=\d/);
    await sleep(2500);
    t.send('Write-Host "ALIVE_RC=$LASTEXITCODE OK=$? PREF=$ErrorActionPreference."\r');
    const alive = await t.wait(/PREF=\w+\./, 8000);
    say("Q5", `${sh} end=${k} window alive=${alive}`, tail(t.out, 250)); t.kill();
  }
  r = await run(exe, cmd(irm("/end-strict.ps1") + `; Write-Host "PREF=$ErrorActionPreference."`));
  say("Q5", `${sh} irm-iex preference afterwards`, tail(r.out, 200));
  for (const k of ["utf8", "nocharset", "octet", "bom"]) {
    r = await run(exe, cmd(irm(`/t-${k}.ps1`)));
    say("Q5x", `${sh} content ${k} exit=${r.code} (good is 97,183,98)`, tail(r.out, 200));
  }

  r = await run(exe, cmd(`& ([scriptblock]::Create((irm ${url}/sealed.ps1))) --yes b`), { env: { ...process.env, MARKFILE: `${T}\\sealed-args-${sh}` } });
  say("Q8", `${sh} sealed form with two options exit=${r.code}`, (await import("node:fs")).readFileSync(`${T}\\sealed-args-${sh}`, "utf8").trim());

  // Q8
  for (const [k, v] of Object.entries(forms)) {
    const env = { ...process.env, MARKFILE: `${T}\\mark-${sh}-${k}` };
    r = await run(exe, [...base, "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", `${T}\\cuts.ps1`, k], { env, timeout: 120000 });
    say("Q8", `${sh} iex every-char ${k}`, tail(r.out, 600));
    const hit = [];
    const n = v.split("\n").length;
    for (let i = 1; i <= n; i++) {
      const m = `${T}\\line-${sh}-${k}-${i}`;
      await run(exe, cmd(irm(`/cut-${k}-${i}.ps1`)), { env: { ...process.env, MARKFILE: m } });
      if ((await import("node:fs")).existsSync(m)) hit.push(i);
    }
    say("Q8", `${sh} irm-iex every-line ${k} lines=${n}`, `ran after lines ${JSON.stringify(hit)}`);
  }
}
process.exit(0);
