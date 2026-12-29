// Measurement only, never merges: one Ctrl-C while the installer updates Core
// from 1.0.2 and the download of the next version stalls.
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { base, clean, marked, run, say, shells, sleep, tail, terminal, T } from "./lib.mjs";

const script = join(dirname(new URL(import.meta.url).pathname.slice(1)), "..", "..", "install", "install.ps1");
let tarballAsked = 0;
const registry = createServer((req, res) => {
  const path = decodeURIComponent(req.url.split("?")[0]);
  const self = `http://127.0.0.1:${registry.address().port}`;
  if (path === "/@opum-ai/core") {
    const dist = { tarball: `${self}/core.tgz`, shasum: "0".repeat(40) };
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ name: "@opum-ai/core", "dist-tags": { latest: "1.0.3" }, versions: { "1.0.3": { name: "@opum-ai/core", version: "1.0.3", dist } } }));
  }
  if (path === "/core.tgz") {
    tarballAsked++;
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "1000000" });
    return res.write(Buffer.alloc(1000)); // and never more
  }
  res.writeHead(302, { location: "https://registry.npmjs.org" + req.url });
  res.end();
});
await new Promise((r) => registry.listen(0, "127.0.0.1", r));

const npm = join(dirname(process.execPath), "npm.cmd");
for (const [sh, exe] of shells) {
  for (const form of ["command", "window"]) {
    const name = `${sh}-${form}`;
    const prefix = join(T, `prefix-${name}`);
    const env = { ...process.env, npm_config_prefix: prefix, npm_config_cache: join(T, `cache-${name}`), OPUM_VERSION: "1.0.3" };
    const asked = await run("cmd.exe", ["/d", "/s", "/c", `""${npm}" prefix -g"`], { env, windowsVerbatimArguments: true });
    say("probe", `${name} npm and its global folder`, `${npm} -> ${asked.out.trim()}`);
    if (asked.out.trim().toLowerCase() !== prefix.toLowerCase()) throw new Error("npm's global folder is not the temporary one; stopping");
    const first = await run("cmd.exe", ["/d", "/s", "/c", `""${npm}" install -g --ignore-scripts @opum-ai/core@1.0.2"`], { env, windowsVerbatimArguments: true, timeout: 180000 });
    say("ctrlc", `${name} install 1.0.2 exit=${first.code}`, tail(first.out, 200));
    const entry = join(prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs");
    const works = async () => {
      const direct = await run(process.execPath, [entry, "--version"], { env });
      const shim = await run("cmd.exe", ["/d", "/s", "/c", `""${join(prefix, "opum.cmd")}" --version"`], { env, windowsVerbatimArguments: true });
      return `entry=${existsSync(entry)} node=${direct.code}:${tail(direct.out, 80)} opum.cmd=${shim.code}:${tail(shim.out, 80)}`;
    };
    say("ctrlc", `${name} before`, await works());

    const call = `Set-Location -LiteralPath $env:USERPROFILE; & ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${script}'))) --yes`;
    const registryEnv = { ...env, npm_config_registry: `http://127.0.0.1:${registry.address().port}/` };
    const t = form === "command"
      ? terminal(exe, [...base, "-ExecutionPolicy", "Bypass", "-Command", call], { env: registryEnv })
      : terminal(exe, [...base, "-NoExit", "-ExecutionPolicy", "Bypass"], { env: registryEnv });
    if (form === "window") { await t.wait(/PS .*>/); t.send(call + "\r"); }
    const before = tarballAsked;
    const started = await t.wait(/Installing Opum Core 1\.0\.3/, 60000);
    for (let i = 0; i < 600 && tarballAsked === before; i++) await sleep(100);
    say("ctrlc", `${name} installing=${started} stalled=${tarballAsked > before}`, "");
    await sleep(3000);
    t.send("\x03");
    const pressed = Date.now();
    // Wait for npm to end by itself; nothing is typed or closed before that.
    const ended = await t.wait(/Terminate batch job \(Y\/N\)\?|could not install Opum Core|The install was stopped/i, 360000);
    say("ctrlc", `${name} npm ended=${ended} after ${Math.round((Date.now() - pressed) / 1000)}s`, tail(t.out, 500));
    const answer = { "ps51-command": "y", "ps51-window": "n", "ps7-command": "n", "ps7-window": "y" }[name];
    if (/Terminate batch job/i.test(clean(t.out))) { t.send(answer + "\r"); say("ctrlc", `${name} answered ${answer}`, ""); }
    await sleep(8000);
    if (form === "command") say("ctrlc", `${name} exit=${await t.exit(30000)} line=${clean(t.out).includes("The install was stopped")}`, tail(t.out, 700));
    else {
      t.send('Write-Host "ALIVE rc=$LASTEXITCODE."\r');
      const alive = await t.wait(/ALIVE rc=-?\d*\./, 20000);
      say("ctrlc", `${name} window alive=${alive} line=${clean(t.out).includes("The install was stopped")}`, tail(t.out, 700));
    }
    t.kill();
    await sleep(3000);
    say("ctrlc", `${name} left running`, JSON.stringify(await marked(`prefix-${name}`)));
    say("ctrlc", `${name} after`, await works());
  }
}
registry.close();
process.exit(0);
