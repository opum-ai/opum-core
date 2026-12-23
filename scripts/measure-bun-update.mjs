// Measurement: `opum update` with bun really moves both modules from 1.0.0 to
// 1.0.1. The modules are stand-ins; Core is the real tarball.
import { spawn } from "node:child_process"; import { createHash } from "node:crypto"; import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { delimiter, dirname, join } from "node:path";
const opt = (n) => process.argv[process.argv.indexOf(n) + 1]; const core = opt("--core"), win = process.platform === "win32", nodeDir = dirname(process.execPath);
const npmCli = [join(nodeDir, "node_modules/npm/bin/npm-cli.js"), join(nodeDir, "../lib/node_modules/npm/bin/npm-cli.js")].find(existsSync);
const root = realpathSync(mkdtempSync(join(tmpdir(), "bun update ")));
const run = (c, a, o) => new Promise((r) => { const p = spawn(c, a, o); let t = ""; p.stdout.on("data", (d) => { t += d; }); p.stderr.on("data", (d) => { t += d; }); p.on("error", (e) => r({ s: null, t: String(e) })); p.on("close", (s) => r({ s, t })); });
const table = new Map();
const put = (manifest, file) => { const bytes = readFileSync(file); const e = table.get(manifest.name) ?? {}; e[manifest.version] = { manifest, bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` }; table.set(manifest.name, e); };
put({ name: "@opum-ai/core", version: "1.0.0", bin: { opum: "bin/opum.cjs" } }, core);
for (const m of ["context", "tasks"]) for (const v of ["1.0.0", "1.0.1"]) {
  const d = join(root, `${m}-${v}`); mkdirSync(d); const manifest = { name: `@opum-ai/${m}`, version: v, bin: { [`opum-${m}`]: "cli.js" } };
  writeFileSync(join(d, "package.json"), JSON.stringify(manifest)); writeFileSync(join(d, "cli.js"), `#!/usr/bin/env node\nconsole.log("${v}");\n`);
  const p = await run(process.execPath, [npmCli, "pack", "--silent"], { cwd: d }); put(manifest, join(d, p.t.trim().split(/\r?\n/).pop()));
}
let origin; const server = createServer((q, s) => { const [n, v] = decodeURIComponent(new URL(q.url, "http://x").pathname.slice(1)).split("/-/"); const e = table.get(n); if (!e) { s.statusCode = 404; return s.end("{}"); }
  if (v) return s.end(e[v.replace(".tgz", "")].bytes); const vs = Object.keys(e); s.setHeader("content-type", "application/json");
  s.end(JSON.stringify({ name: n, "dist-tags": { latest: vs.at(-1) }, versions: Object.fromEntries(vs.map((x) => [x, { ...e[x].manifest, dist: { tarball: `${origin}/${n}/-/${x}.tgz`, integrity: e[x].integrity } }])) })); });
await new Promise((r) => server.listen(0, "127.0.0.1", r)); origin = `http://127.0.0.1:${server.address().port}`;
const tools = join(root, "tools"), home = join(root, "home"), g = join(root, "g"); for (const d of [tools, home, join(g, "bin")]) mkdirSync(d, { recursive: true });
await run(process.execPath, [npmCli, "install", "--prefix", tools, "--no-audit", "--no-fund", "bun@1.4.2"], { cwd: tools }); await run(process.execPath, [join(tools, "node_modules/bun/install.js")], { cwd: join(tools, "node_modules/bun") });
writeFileSync(join(home, ".npmrc"), `@opum-ai:registry=${origin}/\n`);
const env = {}; for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "SystemDrive", "windir"]) if (process.env[k]) env[k] = process.env[k];
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, "A"), LOCALAPPDATA: join(home, "L"), BUN_INSTALL: g, PATH: [join(g, "bin"), join(tools, "node_modules/.bin"), nodeDir, ...(win ? [join(process.env.SystemRoot, "System32")] : ["/usr/bin", "/bin"])].join(delimiter) });
const sh = async (l) => { const r = await run(l, [], { cwd: home, env, shell: true }); console.log(`$ ${l} -> exit ${r.s}\n${r.t.trim()}`); return r; };
await sh("bun add -g @opum-ai/core @opum-ai/context@1.0.0 @opum-ai/tasks@1.0.0"); const a = await sh("opum list"); const u = await sh("opum update"); const b = await sh("opum list"); const c = await sh("opum tasks --version"); const d = await sh("opum context --version");
server.close(); const ok = (a.t.match(/ 1\.0\.0/g) ?? []).length === 2 && u.s === 0 && (b.t.match(/ 1\.0\.1/g) ?? []).length === 2 && c.t.trim() === "1.0.1" && d.t.trim() === "1.0.1";
console.log(`BUN UPDATE ${ok ? "PASS" : "FAIL"} ${process.platform}-${process.arch}`); process.exit(ok ? 0 : 1);
