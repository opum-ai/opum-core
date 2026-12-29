// Measurement only, never merges.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sys = process.env.SystemRoot || "C:\\Windows";
export const T = join(process.env.RUNNER_TEMP, "trial with space");
mkdirSync(T, { recursive: true });
export const PS51 = join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
export const PS7 = (process.env.PATH || "").split(";").map((d) => join(d, "pwsh.exe")).find(existsSync);
export const shells = [["ps51", PS51], ["ps7", PS7]];
export const base = ["-NoProfile", "-NoLogo"];

export function say(q, name, value) {
  console.log(`R|${q}|${name}|${typeof value === "string" ? value : JSON.stringify(value)}`);
}
export const clean = (s) =>
  s.replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, " ").replace(/\x1b[=>]/g, "").replace(/\r/g, "");
export const tail = (s, n = 500) => clean(s).replace(/\s+/g, " ").trim().slice(-n);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function file(name, text) {
  const p = join(T, name);
  writeFileSync(p, text);
  return p;
}

/** Run without a terminal. stdin is a pipe that is closed after `input`. */
export function run(exe, args, { input, env, cwd, timeout = 90000, ...rest } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = "";
    const child = spawn(exe, args, { env: env || process.env, cwd: cwd || T, ...rest });
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    child.on("error", (e) => (out += `SPAWNERROR ${e.message}`));
    const timer = setTimeout(() => { out += " TIMEDOUT"; child.kill(); }, timeout);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, ms: Date.now() - started });
    });
    child.stdin?.end(input ?? "");
  });
}

/** A ConPTY stand-in for a window. */
export function terminal(exe, args, { env } = {}) {
  const pty = createRequire(join(process.env.RUNNER_TEMP, "pty", "x.js"))("node-pty");
  const p = pty.spawn(exe, args, { cols: 200, rows: 50, cwd: T, env: env || process.env });
  const t = { out: "", code: undefined, mark: 0, pid: p.pid };
  p.onData((d) => {
    t.out += d;
    if (d.includes("\x1b[6n")) p.write("\x1b[1;1R");
  });
  p.onExit(({ exitCode }) => (t.code = exitCode));
  t.send = (s) => p.write(s);
  /** Wait for text that appears after the last thing waited for. */
  t.wait = async (re, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const seen = clean(t.out).slice(t.mark);
      const m = re.exec(seen);
      if (m) { t.mark += m.index + m[0].length; return true; }
      if (t.code !== undefined) { await sleep(300); if (!re.test(clean(t.out).slice(t.mark))) return false; continue; }
      await sleep(100);
    }
    return false;
  };
  t.exit = async (ms = 15000) => {
    const end = Date.now() + ms;
    while (t.code === undefined && Date.now() < end) await sleep(100);
    return t.code === undefined ? "still-open" : t.code;
  };
  t.kill = () => { try { p.kill(); } catch {} };
  return t;
}

export function serve(routes) {
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      const r = routes[req.url];
      if (!r) { res.writeHead(404); return res.end("no"); }
      res.writeHead(200, { "content-type": r.type || "text/plain; charset=utf-8" });
      res.end(r.body);
    });
    s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${s.address().port}`));
  });
}

/** Processes whose command line holds the marker, the asking one excluded. */
export async function marked(marker) {
  const r = await run(PS51, [...base, "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.ProcessId -ne $PID } | ForEach-Object { '{0}:{1}' -f $_.Name,$_.ProcessId }`]);
  return r.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}
