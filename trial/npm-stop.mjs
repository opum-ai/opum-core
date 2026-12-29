// Measurement only, never merges: what stopping npm in the middle of an update leaves behind.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const nodeBin = dirname(process.execPath);
const self = fileURLToPath(import.meta.url);

// The stand-in for Core: it runs npm, survives Ctrl-C and reports how npm ended.
if (process.argv[2] === "core") {
  const { cli, args, env, detached, cwd } = JSON.parse(readFileSync(process.argv[3], "utf8"));
  process.on("SIGINT", () => console.log("CORE_GOT_CTRL_C"));
  const npm = spawn(process.execPath, [cli, ...args], { env, cwd, detached, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  npm.stdout.on("data", (d) => (said += d));
  npm.stderr.on("data", (d) => (said += d));
  npm.on("exit", (code, signal) => {
    console.log(`NPM_EXIT code=${code} signal=${signal} said=${said.replace(/\s+/g, " ").slice(0, 140)}`);
    setTimeout(() => process.exit(0), 200);
  });
} else await main();

async function main() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "npm-stop-")));
  const bundled = windows ? join(nodeBin, "node_modules", "npm", "bin", "npm-cli.js") : join(nodeBin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const clis = [bundled, ...(process.env.NPM12_CLI ? [process.env.NPM12_CLI] : [])];
  writeFileSync(join(base, "npmrc"), "");
  const home = join(base, "home");
  mkdirSync(home);
  const system = windows ? Object.fromEntries(["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP"].map((k) => [k, process.env[k]])) : {};
  const clean = { ...system, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    PATH: [nodeBin, windows ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin"].join(delimiter),
    npm_config_userconfig: join(base, "npmrc"), npm_config_update_notifier: "false" };

  const tarballs = new Map();
  const names = ["@opum-ai/context", "@opum-ai/tasks"];
  const shape = (name, version) => name.endsWith("-data") ? {} :
    { bin: { [`opum-${name.split("/")[1]}`]: "bin/start.js" }, dependencies: { [`${name}-data`]: version } };
  for (const version of ["1.0.0", "1.0.1"])
    for (const name of names.flatMap((n) => [`${n}-data`, n])) {
      const dir = join(base, "src", `${name}-${version}`.replace(/[@/]/g, "_"));
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, ...shape(name, version) }));
      writeFileSync(join(dir, "bin", "start.js"), `#!/usr/bin/env node\nconsole.log("${version}")\n`);
      writeFileSync(join(dir, "payload"), randomBytes(2_000_000));
      const made = spawnSync(process.execPath, [bundled, "pack", "--pack-destination", base], { cwd: dir, env: { ...clean, npm_config_cache: join(base, "pack-cache") }, encoding: "utf8" });
      tarballs.set(`${name}@${version}`, readFileSync(join(base, made.stdout.trim().split("\n").pop().trim())));
    }

  let latest = "1.0.0";
  let stall = false;
  let held = [];
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url.split("?")[0]).slice(1);
    if (path.startsWith("t/")) {
      const key = path.slice(2);
      const body = tarballs.get(key);
      response.writeHead(200, { "content-length": body.length });
      if (stall && key === "@opum-ai/context-data@1.0.1") {
        response.write(body.subarray(0, body.length / 2));
        return void held.push(() => response.destroyed || response.end(body.subarray(body.length / 2)));
      }
      return void response.end(body);
    }
    const versions = {};
    for (const [key, body] of tarballs) {
      const at = key.lastIndexOf("@");
      if (key.slice(0, at) !== path) continue;
      const version = key.slice(at + 1);
      versions[version] = { name: path, version, ...shape(path, version),
        dist: { tarball: `http://127.0.0.1:${server.address().port}/t/${key}`, integrity: `sha512-${createHash("sha512").update(body).digest("base64")}` } };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ name: path, "dist-tags": { latest }, versions }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (done, ms) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await sleep(100); return done(); };

  // Never spawnSync here: the registry runs in this process.
  function run(cli, args, env) {
    const child = spawn(process.execPath, [cli, ...args], { env, cwd: base });
    const got = { out: "", code: undefined, pid: child.pid, child };
    child.stdout.on("data", (d) => (got.out += d));
    child.stderr.on("data", (d) => (got.out += d));
    child.on("close", (code) => (got.code = code));
    return got;
  }

  function state(prefix, env) {
    const root = windows ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
    return ["context", "tasks"].map((name) => {
      let version = "missing";
      try { version = JSON.parse(readFileSync(join(root, "@opum-ai", name, "package.json"), "utf8")).version; } catch {}
      const ran = windows
        ? spawnSync(process.env.ComSpec, ["/d", "/c", `opum-${name}.cmd`], { cwd: prefix, env: { ...env, PATH: `${prefix}${delimiter}${env.PATH}` }, encoding: "utf8", timeout: 20_000 })
        : spawnSync(join(prefix, "bin", `opum-${name}`), [], { env, encoding: "utf8", timeout: 20_000 });
      return `opum-${name}=${version}/${ran.status === 0 ? `runs:${ran.stdout.trim()}` : "BROKEN"}`;
    }).join(" ");
  }

  const cases = [
    { name: "control, nothing stops it", how: "none" },
    { name: "npm gives up by its own limit", how: "none", stall: true, limit: 8_000 },
    { name: "taskkill /T /F mid-download", how: "kill", stall: true },
    { name: "Ctrl-C, same console, download ends 6 s later", how: "press", stall: true, release: 6_000 },
    { name: "Ctrl-C, same console, npm's limit ends it", how: "press", stall: true, limit: 15_000 },
    { name: "Ctrl-C, npm detached, download ends 6 s later", how: "press", stall: true, release: 6_000, detached: true },
    { name: "Ctrl-C, npm detached, npm's limit ends it", how: "press", stall: true, limit: 15_000, detached: true },
  ];
  let number = 0;
  for (const cli of clis) {
    const version = spawnSync(process.execPath, [cli, "--version"], { env: clean, encoding: "utf8" }).stdout.trim();
    for (const one of cases) {
      if (one.how === "press" && !process.env.PTY_DIR) continue;
      const prefix = join(base, `prefix-${++number}`);
      mkdirSync(prefix);
      const env = { ...clean, npm_config_prefix: prefix, npm_config_cache: join(base, `cache-${number}`), npm_config_registry: `http://127.0.0.1:${server.address().port}/` };
      const root = spawnSync(process.execPath, [cli, "root", "-g"], { env, cwd: base, encoding: "utf8" }).stdout.trim();
      console.log(`npm ${version} at ${cli}; global folder ${root}`);
      if (!root.startsWith(prefix)) throw new Error("not the temporary global folder; stopping");
      const args = (v) => ["install", "-g", "--ignore-scripts", `--fetch-timeout=${one.limit ?? 120_000}`, "--fetch-retries=0", ...names.map((n) => `${n}@${v}`)];
      latest = "1.0.0"; stall = false;
      const first = run(cli, args("1.0.0"), env);
      await until(() => first.code !== undefined, 90_000);
      const before = state(prefix, env);
      latest = "1.0.1"; stall = one.stall ?? false; held = [];
      let ended = "";
      const began = Date.now();
      if (one.how === "press") {
        const order = join(base, `order-${number}.json`);
        writeFileSync(order, JSON.stringify({ cli, args: args("1.0.1"), env, detached: one.detached ?? false, cwd: base }));
        const pty = createRequire(join(process.env.PTY_DIR, "x.js"))("node-pty");
        const window = pty.spawn(process.execPath, [self, "core", order], { cols: 250, rows: 50, cwd: base, env: clean });
        let out = "", closed;
        window.onData((d) => { out += d; if (d.includes("\x1b[6n")) window.write("\x1b[1;1R"); });
        window.onExit(({ exitCode }) => (closed = exitCode));
        await until(() => held.length > 0, 60_000);
        await sleep(2_000);
        const pressed = Date.now();
        window.write("\x03");
        if (one.release) setTimeout(() => held.forEach((end) => end()), one.release);
        await until(() => closed !== undefined, 90_000);
        const text = out.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[A-Za-z]|\x1b[=>]|\r/g, "").replace(/\n/g, " ");
        ended = `core_got_ctrl_c=${text.includes("CORE_GOT_CTRL_C")} npm_ended=${((Date.now() - pressed) / 1000).toFixed(1)}s_after_press ${/NPM_EXIT.{0,170}/.exec(text)?.[0] ?? "NO_EXIT_SEEN " + text.slice(-200)}`;
        if (closed === undefined) window.kill();
      } else {
        const update = run(cli, args("1.0.1"), env);
        if (one.how === "kill") {
          await until(() => held.length > 0, 60_000);
          await sleep(2_000);
          if (windows) spawnSync(join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(update.pid)]);
          else update.child.kill("SIGKILL");
        }
        await until(() => update.code !== undefined, 90_000);
        ended = `npm_code=${update.code} after ${((Date.now() - began) / 1000).toFixed(1)}s`;
      }
      await sleep(1_500);
      console.log(`R|${version}|${one.name}|${ended}|before: ${before}|after: ${state(prefix, env)}`);
    }
  }
  server.closeAllConnections();
  server.close();
  process.exit(0);
}
