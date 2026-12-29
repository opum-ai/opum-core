// Measurement only, never merges: the same install command repairs a Core that
// was broken by closing the window while npm updated it.
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { base, clean, run, say, shells, sleep, tail, terminal, T } from "./lib.mjs";

const script = join(dirname(new URL(import.meta.url).pathname.slice(1)), "..", "..", "install", "install.ps1");
const npm = join(dirname(process.execPath), "npm.cmd");
const cmd = (line, env, cwd) => run("cmd.exe", ["/d", "/s", "/c", `"${line}"`], { env, cwd, windowsVerbatimArguments: true, timeout: 180000 });

// 1.0.3 is not published: 1.0.2 under that number.
const src = join(T, "src");
const srcEnv = { ...process.env, npm_config_prefix: src };
await cmd(`"${npm}" install -g --ignore-scripts @opum-ai/core@1.0.2`, srcEnv);
const pack = join(T, "pack");
cpSync(join(src, "node_modules", "@opum-ai", "core"), pack, { recursive: true, filter: (p) => !p.slice(src.length).includes("core\\node_modules") });
const manifest = { ...JSON.parse(readFileSync(join(pack, "package.json"), "utf8")), version: "1.0.3" };
delete manifest.scripts;
writeFileSync(join(pack, "package.json"), JSON.stringify(manifest));
say("repair", "pack", tail((await cmd(`"${npm}" pack --ignore-scripts`, srcEnv, pack)).out, 100));
const tgz = readFileSync(join(pack, "opum-ai-core-1.0.3.tgz"));

let stall = false;
let asked = 0;
const registry = createServer((req, res) => {
  const path = decodeURIComponent(req.url.split("?")[0]);
  const self = `http://127.0.0.1:${registry.address().port}`;
  if (path === "/@opum-ai/core") {
    const dist = { tarball: `${self}/core.tgz`, integrity: "sha512-" + createHash("sha512").update(tgz).digest("base64"), shasum: createHash("sha1").update(tgz).digest("hex") };
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ name: "@opum-ai/core", "dist-tags": { latest: "1.0.3" }, versions: { "1.0.3": { ...manifest, dist } } }));
  }
  if (path === "/core.tgz") {
    asked++;
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(tgz.length) });
    if (stall) return res.write(tgz.subarray(0, 100));
    return res.end(tgz);
  }
  res.writeHead(302, { location: "https://registry.npmjs.org" + req.url });
  res.end();
});
await new Promise((r) => registry.listen(0, "127.0.0.1", r));

const call = `Set-Location -LiteralPath $env:USERPROFILE; & ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${script}'))) --yes`;
for (const [sh, exe] of shells) {
  for (const state of ["closed-window", "entry-gone-1.0.3", "entry-gone-1.0.2"]) {
    const name = `${sh}-${state}`;
    const prefix = join(T, `p-${name}`);
    const env = { ...process.env, npm_config_prefix: prefix, npm_config_cache: join(T, `c-${name}`) };
    const where = (await cmd(`"${npm}" prefix -g`, env)).out.trim();
    say("probe", `${name} npm and its global folder`, `${npm} -> ${where}`);
    if (where.toLowerCase() !== prefix.toLowerCase()) throw new Error("npm's global folder is not the temporary one; stopping");
    const entry = join(prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs");
    const works = async () => {
      const shim = await cmd(`"${join(prefix, "opum.cmd")}" --version`, env);
      return `entry=${existsSync(entry)} opum.cmd=${shim.code}:${tail(shim.out, 60)}`;
    };
    const registryEnv = { ...env, npm_config_registry: `http://127.0.0.1:${registry.address().port}/` };
    stall = false;
    if (state === "entry-gone-1.0.3") await cmd(`"${npm}" install -g --ignore-scripts @opum-ai/core@1.0.3`, registryEnv);
    else await cmd(`"${npm}" install -g --ignore-scripts @opum-ai/core@1.0.2`, env);
    if (state === "closed-window") {
      stall = true;
      const before = asked;
      const t = terminal(exe, [...base, "-NoExit", "-ExecutionPolicy", "Bypass"], { env: { ...registryEnv, npm_config_cache: join(T, `c2-${name}`) } });
      await t.wait(/PS .*>/);
      t.send(call + "\r");
      for (let i = 0; i < 900 && asked === before; i++) await sleep(100);
      await sleep(3000);
      t.send("\x03");
      await sleep(3000);
      t.kill();
      await sleep(5000);
      stall = false;
    } else rmSync(entry);
    say("repair", `${name} broken`, await works());
    const again = await run(exe, [...base, "-ExecutionPolicy", "Bypass", "-Command", call], { env: registryEnv, timeout: 300000 });
    say("repair", `${name} same command again exit=${again.code}`, tail(clean(again.out), 700));
    say("repair", `${name} after`, await works());
  }
}
registry.close();
process.exit(0);
