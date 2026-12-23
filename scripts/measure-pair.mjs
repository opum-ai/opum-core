// Measurement, not a gate: do the installed context and tasks programs find
// and start each other after a real `npm install -g`, under every set of
// names? The scope @opum-ai comes from a local registry that serves the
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

const rows = [];
const run = (command, args, options) => new Promise((resolve) => {
  const child = spawn(command, args, options);
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("error", (e) => resolve({ status: null, stdout, stderr: String(e) }));
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});
const root = realpathSync(mkdtempSync(join(tmpdir(), "opum pair ")));

async function setup(name, specs) {
  const base = join(root, name), prefix = join(base, "prefix"), home = join(base, "home"), repo = join(base, "repo");
  for (const d of [prefix, home, repo]) mkdirSync(d, { recursive: true });
  const rc = join(base, "npmrc");
  writeFileSync(rc, `@opum-ai:registry=${origin}/\nprefix=${prefix}\ncache=${join(base, "cache")}\nupdate-notifier=false\nfund=false\naudit=false\n`);
  const bin = win ? prefix : join(prefix, "bin");
  const system = win
    ? [join(process.env.SystemRoot, "System32"), process.env.SystemRoot, join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0"), "C:\\Program Files\\Git\\cmd"]
    : ["/usr/bin", "/bin"];
  const env = {};
  for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "SystemDrive", "windir", "PROCESSOR_ARCHITECTURE"]) if (process.env[k]) env[k] = process.env[k];
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), LOCALAPPDATA: join(home, "Local"), PATH: [bin, nodeDir, ...system].join(delimiter), NPM_CONFIG_USERCONFIG: rc, OPUM_CONTEXT_QUEST_ACTOR: "test", OPUM_CONTEXT_QUEST_ACTOR_KIND: "human" });
  const installed = await run(process.execPath, [npmCli, "install", "-g", ...specs], { cwd: base, env });
  record(name, `npm install -g ${specs.join(" ")}`, installed, installed.status === 0);
  const sh = (line) => run(line, [], { cwd: repo, env, shell: true });
  for (const g of ["init -q .", "config user.email t@example.invalid", "config user.name t"]) await sh(`git ${g}`);
  return { sh, commands: existsSync(bin) ? readdirSync(bin).filter((f) => /^(opum|lore|quest)/.test(f)) : [] };
}
function record(set, step, r, pass) {
  rows.push({ set, step, exit: r.status, pass, stdout: r.stdout.slice(0, 1500), stderr: r.stderr.slice(0, 1500) });
  console.log(`${pass ? "PASS" : "FAIL"} [${set}] ${step} -> exit ${r.status}${pass ? "" : `\n    out ${r.stdout.slice(0, 400)}\n    err ${r.stderr.slice(0, 600)}`}`);
}
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };

async function pair(name, specs, ctx, tsk) {
  const s = await setup(name, specs);
  console.log(`     commands on PATH: ${s.commands.join(" ")}`);
  const step = async (line, ok = () => true, exit = 0) => { const r = await s.sh(line); record(name, line, r, r.status === exit && ok(r)); return r; };
  await step(`${ctx} --version`, (r) => /\b1\.0\.0\b/.test(r.stdout));
  await step(`${tsk} --version`, (r) => /\b1\.0\.0\b/.test(r.stdout));
  await step(`${tsk} init --name T --task-id-prefix TST --skill-source none`);
  await step(`${ctx} init --yes --tracker quest`);
  await step(`${tsk} task create "Linked task" --actor test --actor-kind human --json`, (r) => r.stdout.includes("TST-1"));
  await step(`${ctx} new story "First story"`);
  await step(`${ctx} link stories/first-story TST-1`);
  await step(`${ctx} rollup stories/first-story --json`, (r) => r.stdout.includes("TST-1"));
  // The story must name the task and the task must name the story.
  await step(`${tsk} task view TST-1 --json`, (r) => json(r) !== null && r.stdout.includes("stories/first-story"));
  // Before a sync the check must see the task's status and report the drift.
  await step(`${ctx} check`, (r) => r.stdout.includes("status-drift") && r.stdout.includes('"todo"'), 6);
  await step(`${ctx} sync`);
  await step(`${ctx} check`, (r) => /\b0 errors/.test(r.stdout));
  await step(`${tsk} task edit TST-1 --title "Renamed & checked" --actor test --actor-kind human --json`, (r) => r.stdout.includes("Renamed"));
  await step(`${ctx} sync`);
  await step(`${ctx} rollup stories/first-story --json`, (r) => r.stdout.includes("Renamed & checked"));
}
await pair("new-names", ["@opum-ai/context", "@opum-ai/tasks"], "opum-context", "opum-tasks");
await pair("old-names", ["@opum-ai/lore", "@opum-ai/quest"], "lore", "quest");
if (core) await pair("through-opum", ["@opum-ai/core", "@opum-ai/context", "@opum-ai/tasks"], "opum context", "opum tasks");
// Control: without the tasks program the same command must not succeed.
{
  const s = await setup("control-no-tasks", ["@opum-ai/lore"]);
  const r = await s.sh("lore init --yes --tracker quest");
  record("control-no-tasks", "lore init --yes --tracker quest (must be refused)", r, r.status !== 0 && r.status !== null);
}
// Other managers: does `opum tasks` pass free text on when pnpm, yarn 1 or bun
// installed it? Measured, reported as MEASURED, not judged here.
if (core && process.argv.includes("--managers")) {
  const tools = join(root, "tools");
  mkdirSync(tools, { recursive: true });
  const t = await run(process.execPath, [npmCli, "install", "--prefix", tools, "--no-audit", "--no-fund", "pnpm@10.34.10", "yarn@1.22.22", "bun@1.4.2"], { cwd: tools, env: process.env });
  // npm 12 does not run install scripts by itself; bun's unpacks its program.
  await run(process.execPath, [join(tools, "node_modules", "bun", "install.js")], { cwd: join(tools, "node_modules", "bun"), env: process.env });
  if (t.status !== 0) record("managers", "install pnpm, yarn and bun", t, false);
  else for (const [mgr, add] of [["pnpm", "pnpm add -g"], ["yarn", "yarn global add"], ["bun", "bun add -g"]]) {
    const base = join(root, `m-${mgr}`), home = join(base, "home"), repo = join(base, "repo"), global = join(base, "g");
    for (const d of [home, repo, global, join(global, "bin")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, ".npmrc"), `@opum-ai:registry=${origin}/\n`);
    writeFileSync(join(home, ".yarnrc"), `"@opum-ai:registry" "${origin}"\n`);
    const env = {};
    for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "SystemDrive", "windir", "PROCESSOR_ARCHITECTURE"]) if (process.env[k]) env[k] = process.env[k];
    const local = join(home, "Local");
    const sys = win ? [join(process.env.SystemRoot, "System32"), process.env.SystemRoot, "C:\\Program Files\\Git\\cmd"] : ["/usr/bin", "/bin"];
    Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), LOCALAPPDATA: local, PNPM_HOME: global, BUN_INSTALL: global,
      PATH: [global, join(global, "bin"), join(local, "Yarn", "bin"), join(tools, "node_modules", ".bin"), nodeDir, ...sys].join(delimiter) });
    if (!win) env.PREFIX = global;
    const sh = (line) => run(line, [], { cwd: repo, env, shell: true });
    await sh("git init -q .");
    for (const line of [`${add} @opum-ai/core @opum-ai/tasks`, "opum tasks --version", "opum tasks init --name T --task-id-prefix TST --skill-source none",
      'opum tasks task create "two words" --actor test --actor-kind human --json', "opum tasks task view TST-1 --json", 'opum-tasks task create "direct words" --actor test --actor-kind human --json', "opum list", "opum add context"]) {
      const r = await sh(line);
      rows.push({ set: `manager-${mgr}`, step: line, exit: r.status, pass: true, measured: true, stdout: r.stdout.slice(0, 1500), stderr: r.stderr.slice(0, 1500) });
      console.log(`MEASURED [${mgr}] ${line} -> exit ${r.status} | ${(r.stdout + r.stderr).replace(/\s+/g, " ").slice(0, 330)}`);
    }
  }
}
server.close();
const npmVersion = JSON.parse(readFileSync(join(dirname(npmCli), "../package.json"), "utf8")).version;
const failed = rows.filter((r) => !r.pass).length;
writeFileSync(out, JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version, npm: npmVersion, packages: [...packages].map(([name, p]) => ({ name, version: p.manifest.version, integrity: p.integrity })), rows }, null, 2));
console.log(`${failed === 0 ? "ALL AS EXPECTED" : `${failed} NOT AS EXPECTED`}: ${rows.length} rows, ${process.platform}-${process.arch}, node ${process.version}, npm ${npmVersion}`);
process.exitCode = failed === 0 ? 0 : 1;
