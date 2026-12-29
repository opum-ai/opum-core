// Measurement only, never merges. Questions 6 and 7.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { base, file, run, say, shells, sys, tail, T } from "./lib.mjs";

const node = process.execPath;
const nodeDir = dirname(node);
const runnerNpm = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
const gitDir = (process.env.PATH || "").split(";").find((d) => /git\\cmd\\?$/i.test(d) && existsSync(join(d, "git.exe")));
const system = [join(sys, "System32"), sys, join(sys, "System32", "WindowsPowerShell", "v1.0")];
say("Q6", "machine", `arch=${process.arch} node=${process.version} gitDir=${gitDir}`);

/** An empty profile with its own npm folder. */
function profile(name) {
  const r = join(T, name);
  const d = { home: join(r, "home"), appdata: join(r, "appdata"), local: join(r, "local"), prefix: join(r, "prefix"), cache: join(T, "cache-" + name) };
  Object.values(d).forEach((p) => mkdirSync(p, { recursive: true }));
  const env = {
    SystemRoot: sys, windir: sys, ComSpec: join(sys, "System32", "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD",
    TEMP: join(T, "tmp"), TMP: join(T, "tmp"), ProgramData: process.env.ProgramData, ProgramFiles: process.env.ProgramFiles,
    USERPROFILE: d.home, HOME: d.home, APPDATA: d.appdata, LOCALAPPDATA: d.local,
    npm_config_prefix: d.prefix, npm_config_cache: d.cache, npm_config_userconfig: join(d.home, ".npmrc"),
    npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false",
    Path: [d.prefix, nodeDir, gitDir, ...system].join(";"),
  };
  mkdirSync(env.TEMP, { recursive: true });
  return { ...d, env };
}
/** Prints which npm runs and its global folder; stops if that folder is not the temporary one. */
async function guard(npmCli, p) {
  const r = await run(node, [npmCli, "root", "-g"], { env: p.env });
  const v = await run(node, [npmCli, "--version"], { env: p.env });
  say("Q6", `npm=${npmCli} version=${v.out.trim()} global`, r.out.trim());
  if (!r.out.trim().toLowerCase().startsWith(p.prefix.toLowerCase())) { say("Q6", "STOP", "global folder is not temporary"); process.exit(1); }
}
const cmdRun = (p, line, opt = {}) =>
  run(join(sys, "System32", "cmd.exe"), ["/d", "/s", "/c", `"${line}"`], { env: p.env, windowsVerbatimArguments: true, ...opt });
async function show(q, label, p, line, opt) {
  const r = await cmdRun(p, line, opt);
  say(q, `${label} exit=${r.code} ${r.ms}ms`, tail(r.out, 280));
}

for (const major of ["10", "11", "12"]) {
  const tool = profile(`tool${major}`);
  await guard(runnerNpm, tool);
  const got = await run(node, [runnerNpm, "install", "-g", `npm@${major}`], { env: tool.env, timeout: 180000 });
  const cli = join(tool.prefix, "node_modules", "npm", "bin", "npm-cli.js");
  say("Q6", `get npm@${major} exit=${got.code}`, tail(got.out, 150));
  for (const flag of ["", "--allow-scripts=bun"]) {
    const p = profile(`bun${major}${flag ? "a" : "p"}`);
    await guard(cli, p);
    const i = await run(node, [cli, "install", "-g", ...(flag ? [flag] : []), "bun"], { env: p.env, timeout: 180000 });
    say("Q6", `npm${major} install -g ${flag} bun exit=${i.code} ${i.ms}ms`, tail(i.out, 300));
    await show("Q6", `npm${major} ${flag || "no-flag"} bun --version`, p, "bun --version");
  }
  const p = profile(`opum${major}`);
  await guard(cli, p);
  const i = await run(node, [cli, "install", "-g", "@opum-ai/core@1.0.2", "@opum-ai/tasks@1.0.2", "@opum-ai/context@1.0.2", "@opum-ai/tracker@1.0.0"], { env: p.env, timeout: 240000 });
  say("Q6", `npm${major} install opum set exit=${i.code} ${i.ms}ms`, tail(i.out, 400));
  const bin = join(p.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs");
  for (const args of [["--version"], ["tasks", "--version"], ["context", "--version"], ["tracker", "--version"]]) {
    const r = await run(node, [bin, ...args], { env: p.env });
    say("Q6", `npm${major} opum ${args.join(" ")} (no bun on PATH) exit=${r.code}`, tail(r.out, 250));
  }
  if (major === "11") {
    const withBun = { ...p.env, Path: `${join(T, "bun11a", "prefix")};${p.env.Path}` };
    const r = await run(node, [bin, "tracker", "--version"], { env: withBun });
    say("Q6", `opum tracker --version with bun exit=${r.code}`, tail(r.out, 250));
    // PATH after a prefix change.
    const moved = profile("moved");
    delete moved.env.npm_config_prefix;
    const to = join(T, "moved", "own prefix");
    moved.env.Path = [join(moved.appdata, "npm"), nodeDir, ...system].join(";");
    await run(node, [cli, "config", "set", "prefix", to], { env: moved.env });
    const root = (await run(node, [cli, "root", "-g"], { env: moved.env })).out.trim();
    say("Q6", "after config set prefix: global", root);
    if (root.toLowerCase().startsWith(to.toLowerCase())) {
      const x = await run(node, [cli, "install", "-g", "@opum-ai/core@1.0.2"], { env: moved.env, timeout: 180000 });
      say("Q6", `install into moved prefix exit=${x.code}`, tail(x.out, 150));
      await show("Q6", "where opum with the old PATH", moved, "where opum");
      await show("Q6", "files in the moved prefix", moved, `dir /b "${to}"`);
    }
  }
}
for (const scope of ["User", "Machine"]) {
  const r = await run(shells[0][1], [...base, "-Command", `[Environment]::GetEnvironmentVariable('Path','${scope}') -split ';' | Where-Object { $_ -match 'npm|node|git|WindowsApps' }`]);
  say("Q6", `runner ${scope} Path entries for npm, node, git`, tail(r.out, 300));
}

// Q7
const probe = file("probe.ps1", `
foreach ($n in 'git','node','npm.cmd','winget','bun') {
  $c = @(Get-Command $n -CommandType Application -ErrorAction SilentlyContinue)
  if ($c.Count) { "FOUND $n $($c[0].Source)" } else { "MISSING $n" }
}
$global:LASTEXITCODE = 0
try { git --version; "git call: ok=$? rc=$LASTEXITCODE" } catch { "git call threw $($_.Exception.GetType().Name) rc=$LASTEXITCODE" }
try { $v = node -p "process.versions.node"; "node version=$v rc=$LASTEXITCODE" } catch { "node call threw $($_.Exception.GetType().Name) rc=$LASTEXITCODE" }
if (Get-Command winget -ErrorAction SilentlyContinue) { winget --version; "winget rc=$LASTEXITCODE" }
`);
for (const [sh, ps] of shells) {
  for (const [label, path] of [["full PATH", process.env.PATH], ["system only", system.join(";")]]) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH" || k === "PSModulePath") delete env[k];
    env.Path = path;
    const r = await run(ps, [...base, "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probe], { env });
    say("Q7", `${sh} ${label} exit=${r.code}`, tail(r.out, 600));
  }
}
