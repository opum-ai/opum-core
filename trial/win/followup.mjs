// Measurement only, never merges. Open points of the first run.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { base, file, run, say, serve, shells, sleep, tail, terminal, sys, T } from "./lib.mjs";

const node = process.execPath;
file("ask.cjs", `
const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
rl.on("SIGINT", () => { console.log("NODE_SIGINT"); process.exit(130); });
rl.question("NQ_A? ", () => {});
`);
file("child.cjs", `process.on("SIGINT", () => process.exit(130)); console.log("CHILD_UP"); setTimeout(() => {}, 30000);`);
file("inst.cjs", `
let hit = false;
process.on("SIGINT", () => { hit = true; });
const c = require("node:child_process").spawn(process.execPath, [__dirname + "/child.cjs"], { stdio: ["ignore", "inherit", "inherit"] });
c.on("exit", () => { console.log("LAST_TEXT hit=" + hit); process.exit(hit ? 130 : 0); });
`);
const call = (s) => `& '${node}' '${T}\\${s}'`;
const after = `Write-Host "AFTER_NODE=$LASTEXITCODE"; if ($LASTEXITCODE) { throw "setup ended with $LASTEXITCODE" }`;
const url = await serve({
  "/node.ps1": { body: `${call("ask.cjs")}\n${after}\n` },
  "/inst.ps1": { body: `try { ${call("inst.cjs")}; ${after} } finally { Write-Host "FINALLY rc=$LASTEXITCODE" }\n` },
  "/hello.ps1": { body: `Write-Host 'IRM_IEX_RAN'\n` },
});
const irm = (p) => `irm ${url}${p} | iex`;

for (const [sh, exe] of shells) {
  for (const [what, path, wait] of [["node-readline", "/node.ps1", /NQ_A\?/], ["running-child", "/inst.ps1", /CHILD_UP/]]) {
    let t = terminal(exe, [...base, "-ExecutionPolicy", "Bypass", "-Command", irm(path)]);
    let up = await t.wait(wait);
    await sleep(1000); t.send("\x03");
    say("Q2", `${sh} ${what} command-mode up=${up} exit=${await t.exit()}`, tail(t.out, 400)); t.kill();
    t = terminal(exe, [...base, "-NoExit", "-ExecutionPolicy", "Bypass"]);
    await t.wait(/PS .*>/);
    t.send(irm(path) + "\r");
    up = await t.wait(wait);
    await sleep(1000); t.send("\x03"); await sleep(4000);
    t.send('Write-Host "ALIVE_RC=$LASTEXITCODE."\r');
    const alive = await t.wait(/ALIVE_RC=-?\d*\./, 10000);
    say("Q2", `${sh} ${what} window up=${up} alive=${alive}`, tail(t.out, 400)); t.kill();
  }
  for (const policy of ["Restricted", "AllSigned"]) {
    const env = { ...process.env };
    delete env.PSExecutionPolicyPreference; delete env.PSModulePath;
    for (const [label, command] of [["irm-iex", irm("/hello.ps1")], ["scriptblock", `& ([scriptblock]::Create((irm ${url}/hello.ps1))) --yes`]]) {
      const r = await run(exe, [...base, "-NonInteractive", "-ExecutionPolicy", policy, "-Command", command], { env, input: "" });
      say("Q4", `${sh} ${policy} ${label} exit=${r.code}`, tail(r.out, 300));
    }
  }
}

const core = await import(pathToFileURL(resolve("dist/launcher/presence.js")).href);
say("Q4", "core commit", execFileSync("git", ["rev-parse", "HEAD"]).toString().trim());
const npmCli = join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
const nodeNpm = join(dirname(node), "npm.cmd");
for (const [label, dir] of [["plain", "npm-plain"], ["space-paren", "npm (x) here"], ["ampersand", "npm & co"]]) {
  const prefix = join(T, dir);
  const env = { ...process.env, npm_config_prefix: prefix, npm_config_cache: join(T, "cache"), npm_config_userconfig: file("npmrc", "") };
  const root = (await run(node, [npmCli, "root", "-g"], { env })).out.trim();
  say("Q4", `${label}: npm and global folder before the install`, `${npmCli} -> ${root}`);
  if (!root.toLowerCase().startsWith(T.toLowerCase())) { say("Q4", "STOP", "global folder is not temporary"); process.exit(1); }
  const i = await run(node, [npmCli, "install", "-g", "--no-audit", "--no-fund", "--allow-scripts=@anthropic-ai/claude-code", "@anthropic-ai/claude-code", "@openai/codex", "npm@12"], { env, timeout: 240000 });
  say("Q4", `${label}: install exit=${i.code}`, tail(i.out, 200));
  for (const name of ["claude.cmd", "codex.cmd"]) {
    const p = join(prefix, name);
    if (!existsSync(p)) { say("Q4", `${label} ${name} missing`, p); continue; }
    try {
      const plan = core.planLaunch(p, ["--version"]);
      const r = await run(plan.file, plan.argv, { env, windowsVerbatimArguments: plan.windowsVerbatimArguments, timeout: 60000 });
      say("Q4", `${label} planLaunch ${name} exit=${r.code}`, `${plan.file} out=${tail(r.out, 160)}`);
    } catch (e) { say("Q4", `${label} planLaunch ${name} refused`, e.message); }
    const d = await run(shells[0][1], [...base, "-ExecutionPolicy", "Bypass", "-Command", `& '${p}' --version`], { env, timeout: 60000 });
    say("Q4", `${label} PowerShell ${name} exit=${d.code}`, tail(d.out, 160));
  }
  // The user upgraded npm: Node's own npm.cmd against Core's plan for it.
  const own = await run(join(sys, "System32", "cmd.exe"), ["/d", "/s", "/c", `""${nodeNpm}" --version"`], { env, windowsVerbatimArguments: true });
  const plan = core.planLaunch(nodeNpm, ["--version"]);
  const viaCore = await run(plan.file, plan.argv, { env });
  say("Q4", `${label} npm@12 in the prefix`, `cmd.exe npm.cmd=${tail(own.out, 80)} planLaunch=${tail(viaCore.out, 80)} via ${plan.argv[0]}`);
}
process.exit(0);
