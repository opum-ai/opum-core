// OCORE-74 (part 2): prove, with a real npm and a local registry, that a
// global npm install of @opum-ai/core at a custom prefix, through a symbolic
// link (junction on Windows, plus a run with the prefix in the other letter
// case), is read correctly by `opum add`, `opum list` and `opum update`; and
// that a local install and an npx cache install stop cleanly with exit 6 and
// leave the global folder byte-identical.
// Each case also starts a module through `opum tasks` and checks that hostile
// arguments, the exit code and the two output streams arrive unchanged.
//
// Plain Node, no third-party dependency, POSIX and Windows:
//   node scripts/prove-manager-detection.mjs --core <packed tarball> --npm <the npm command> [--modules <dir>]
//
// --modules serves the real candidate tarballs in <dir> (every *.tgz) instead of
// the stub modules, takes their third-party dependencies from the public npm,
// and uses the real modules in a new git repository in place of the argument
// check. It needs git on PATH.
//
// --npm names the npm command in its real folder (the one that also holds
// `npm.cmd` on Windows): that folder, with every file npm writes, is on the PATH
// of each case. There is no main guard: a guard that misreads a path spelling
// would exit 0 having proved nothing. The exit code is 0 only after the
// `MANAGER DETECTION: ALL <n> PASS` line.
//
// The registry runs in a child process because this script runs npm with
// spawnSync: an in-process server would never answer while npm blocks the
// event loop.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { readCandidateTarball } from "./candidate-tarball.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const IS_WINDOWS = process.platform === "win32";
// What `opum` says when it is not in the global folder of the npm on PATH.
const OTHER_REFUSAL = "the global folder of the npm on PATH is";
const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
// Arguments a module must get byte for byte; none may run as a command.
const HOSTILE_ARGS = [
  'a"b',
  "x & echo INJECTED",
  "a|b",
  "<in>",
  "^c",
  "%PATH%",
  "!x!",
  "",
  "two words",
  "ends with \\",
  "line one\nline two",
];
const HOSTILE_TITLE = 'He said "a & b" | <c> ^d %PATH% !e!';
// With --echo-args a stub prints its arguments as JSON, writes one line to
// stderr and exits with --exit's code; otherwise it prints its version.
const STUB_STDERR = "stub stderr\n";

class CheckError extends Error {}

function requireThat(condition, message) {
  if (!condition) throw new CheckError(message);
}

// ---------------------------------------------------------------------------
// Registry: packuments and tarballs over 127.0.0.1 only, scope @opum-ai only.
// ---------------------------------------------------------------------------

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function tarHeader(name, size, mode) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "latin1");
  header.write(octal(mode, 8), 100, 8, "latin1");
  header.write(octal(0, 8), 108, 8, "latin1");
  header.write(octal(0, 8), 116, 8, "latin1");
  header.write(octal(size, 12), 124, 12, "latin1");
  header.write(octal(0, 12), 136, 12, "latin1");
  header.write("        ", 148, 8, "latin1");
  header.write("0", 156, 1, "latin1");
  header.write("ustar\0", 257, 6, "latin1");
  header.write("00", 263, 2, "latin1");
  header.write(octal(0, 8), 329, 8, "latin1");
  header.write(octal(0, 8), 337, 8, "latin1");
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += header[index];
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return header;
}

function buildTarball(entries) {
  const blocks = [];
  for (const { name, data, mode = 0o644 } of entries) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    blocks.push(tarHeader(name, bytes.length, mode));
    blocks.push(bytes);
    const pad = (512 - (bytes.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function stubPackage(name, binName, versions) {
  const entries = versions.map((version) => {
    const manifest = {
      name,
      version,
      description: "OCORE-74 manager detection proof stub",
      license: "MIT",
      bin: { [binName]: "bin.js" },
    };
    const binScript = `#!/usr/bin/env node
"use strict";
const args = process.argv.slice(2);
if (args.includes("--echo-args")) {
  process.stdout.write(JSON.stringify(args) + "\\n");
  process.stderr.write(${JSON.stringify(STUB_STDERR)});
  const at = args.indexOf("--exit");
  process.exitCode = at === -1 ? 0 : Number(args[at + 1]);
} else {
  process.stdout.write(${JSON.stringify(version)} + "\\n");
}
`;
    const tarball = buildTarball([
      {
        name: "package/package.json",
        data: `${JSON.stringify(manifest, null, 2)}\n`,
        mode: 0o644,
      },
      { name: "package/bin.js", data: binScript, mode: 0o755 },
    ]);
    return { version, manifest, tarball };
  });
  return { name, versions: entries };
}

/**
 * The package.json a real module tarball packs. Not the strict candidate reader:
 * a platform package's binary may exceed that reader's size bound.
 */
function packedManifest(bytes, file) {
  const tar = gunzipSync(bytes);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.toString("utf8", 0, 100).split("\0")[0];
    const size = Number.parseInt(header.toString("latin1", 124, 136), 8);
    if (name === "package/package.json") {
      return JSON.parse(tar.toString("utf8", offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new CheckError(`${file} holds no package/package.json`);
}

/** Every *.tgz in the folder, one version per package, Core itself left out. */
function readModuleTarballs(dir) {
  const modules = new Map();
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".tgz")) continue;
    const tarball = readFileSync(join(dir, file));
    const manifest = packedManifest(tarball, file);
    if (manifest.name === "@opum-ai/core") continue;
    requireThat(
      String(manifest.name).startsWith("@opum-ai/"),
      `${file} names ${JSON.stringify(manifest.name)}, outside the @opum-ai scope`,
    );
    requireThat(!modules.has(manifest.name), `two tarballs in ${dir} name ${manifest.name}`);
    modules.set(manifest.name, { version: manifest.version, manifest, tarball });
  }
  return modules;
}

function buildRegistryState(config) {
  const coreTarball = readFileSync(config.coreTarball);
  const coreManifest = config.coreManifest;
  requireThat(
    coreManifest?.name === "@opum-ai/core",
    `--core tarball names ${JSON.stringify(coreManifest?.name)}, not @opum-ai/core`,
  );
  const packages = new Map();
  packages.set("@opum-ai/core", {
    name: "@opum-ai/core",
    versions: [
      {
        version: coreManifest.version,
        manifest: coreManifest,
        tarball: coreTarball,
      },
    ],
  });
  if (config.modulesDir !== null) {
    for (const [name, entry] of readModuleTarballs(config.modulesDir)) {
      packages.set(name, { name, versions: [entry] });
    }
    return { packages };
  }
  packages.set(
    "@opum-ai/context",
    stubPackage("@opum-ai/context", "opum-context", ["1.0.0", "1.0.1"]),
  );
  packages.set(
    "@opum-ai/tasks",
    stubPackage("@opum-ai/tasks", "opum-tasks", ["1.0.0", "1.0.1"]),
  );
  return { packages };
}

function buildPackument(baseUrl, pkg) {
  const unscoped = pkg.name.slice("@opum-ai/".length);
  const versions = {};
  for (const entry of pkg.versions) {
    const filename = `${unscoped}-${entry.version}.tgz`;
    const tarballUrl = `${baseUrl}@opum-ai/${unscoped}/-/${filename}`;
    const shasum = createHash("sha1").update(entry.tarball).digest("hex");
    const integrity = `sha512-${createHash("sha512")
      .update(entry.tarball)
      .digest("base64")}`;
    versions[entry.version] = {
      ...entry.manifest,
      dist: { tarball: tarballUrl, shasum, integrity },
    };
  }
  const latest = pkg.versions[pkg.versions.length - 1]?.version;
  return {
    name: pkg.name,
    "dist-tags": { latest },
    versions,
  };
}

async function serveRegistry(configPath) {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const state = buildRegistryState(config);
  let baseUrl = "";
  const notFound = (res) => {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Not found" }));
  };
  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, baseUrl).pathname);
    } catch {
      notFound(res);
      return;
    }
    if (!pathname.startsWith("/@opum-ai/")) {
      notFound(res);
      return;
    }
    const rest = pathname.slice("/@opum-ai/".length);
    const separator = rest.indexOf("/-/");
    if (separator !== -1) {
      const name = rest.slice(0, separator);
      const file = rest.slice(separator + 3);
      const pkg = state.packages.get(`@opum-ai/${name}`);
      const entry = pkg?.versions.find(
        (candidate) => `${name}-${candidate.version}.tgz` === file,
      );
      if (entry === undefined) {
        notFound(res);
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", entry.tarball.length);
      res.end(req.method === "HEAD" ? undefined : entry.tarball);
      return;
    }
    if (rest.includes("/")) {
      const slash = rest.indexOf("/");
      const name = rest.slice(0, slash);
      const version = rest.slice(slash + 1);
      const pkg = state.packages.get(`@opum-ai/${name}`);
      const document =
        pkg === undefined
          ? undefined
          : buildPackument(baseUrl, pkg).versions[version];
      if (document === undefined) {
        notFound(res);
        return;
      }
      const body = Buffer.from(JSON.stringify(document), "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Length", body.length);
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    const pkg = state.packages.get(`@opum-ai/${rest}`);
    if (pkg === undefined) {
      notFound(res);
      return;
    }
    const body = Buffer.from(JSON.stringify(buildPackument(baseUrl, pkg)), "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Length", body.length);
    res.end(req.method === "HEAD" ? undefined : body);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  requireThat(
    address !== null && typeof address === "object",
    "the registry did not bind a TCP port",
  );
  const port = address.port;
  baseUrl = `http://127.0.0.1:${port}/`;
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdout.write(`READY ${port}\n`);
}

// ---------------------------------------------------------------------------
// Child-process helpers
// ---------------------------------------------------------------------------

function startRegistry(configPath) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(
      process.execPath,
      [SCRIPT, "--serve-registry", configPath],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectStart(new CheckError("the local registry did not start within 10 s"));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      clearTimeout(timer);
      settled = true;
      if (!line.startsWith("READY ")) {
        child.kill();
        rejectStart(new CheckError(`the local registry printed ${JSON.stringify(line)}`));
        return;
      }
      const port = line.slice("READY ".length);
      resolveStart({
        child,
        url: `http://127.0.0.1:${port}/`,
        async stop() {
          if (child.exitCode !== null) return;
          child.kill();
          await new Promise((resolveExit) => {
            const exitTimer = setTimeout(resolveExit, 2000);
            child.once("exit", () => {
              clearTimeout(exitTimer);
              resolveExit();
            });
          });
        },
      });
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectStart(new CheckError(`the local registry could not start: ${error.message}`));
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectStart(new CheckError(`the local registry exited early with code ${code}`));
    });
  });
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findOnPath(command) {
  const extensions = IS_WINDOWS
    ? ["", ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")]
    : [""];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (dir === "") continue;
    for (const ext of extensions) {
      const candidate = join(dir, command + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The npm invocation: node <cli.js> when a JS entry can be found, else the executable. */
function resolveNpm(input) {
  const npmPath = existsSync(input) ? resolve(input) : findOnPath(input);
  requireThat(
    npmPath !== null && existsSync(npmPath),
    `--npm ${JSON.stringify(input)} does not exist and is not on PATH`,
  );
  const dir = dirname(npmPath);
  const candidates = [];
  const add = (path) => {
    if (isFile(path) && /\.(?:c?m?js)$/i.test(path)) candidates.push(path);
  };
  add(npmPath);
  const real = safeRealpath(npmPath);
  if (real !== null) add(real);
  add(join(dir, "npm-cli.js"));
  add(join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
  add(join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  add(join(dir, "..", "node_modules", "npm", "bin", "npm-cli.js"));
  try {
    const text = readFileSync(npmPath, "utf8");
    for (const match of text.matchAll(/([^\s"']*npm-cli\.js)/di)) {
      let reference = match[1];
      if (!reference) continue;
      reference = reference
        .replace(/%~dp0/gi, `${dir}/`)
        .replace(/%dp0%/gi, `${dir}/`)
        .replace(/\$basedir/gi, dir);
      if (/[$%]/.test(reference)) continue;
      add(resolve(dir, reference));
    }
  } catch {
    // Not a text wrapper; the candidates above govern.
  }
  if (candidates.length > 0) {
    return { kind: "node", file: process.execPath, prefix: [candidates[0]] };
  }
  return { kind: "exec", file: npmPath };
}

function resolveNpx(npmInput, npmInvocation) {
  const baseDir =
    npmInvocation.kind === "node"
      ? dirname(npmInvocation.prefix[0])
      : dirname(resolve(npmInput));
  const candidates = [];
  const add = (path) => {
    if (isFile(path)) candidates.push(path);
  };
  add(join(baseDir, "npx-cli.js"));
  add(join(baseDir, "npx"));
  add(join(baseDir, "npx.cmd"));
  add(join(baseDir, "node_modules", "npm", "bin", "npx-cli.js"));
  add(join(baseDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"));
  add(join(baseDir, "..", "node_modules", "npm", "bin", "npx-cli.js"));
  const js = candidates.find((path) => /\.(?:c?m?js)$/i.test(path));
  if (js !== undefined)
    return { kind: "node", file: process.execPath, prefix: [js] };
  const executable = candidates[0];
  requireThat(
    executable !== undefined,
    `could not locate npx next to --npm ${JSON.stringify(npmInput)}; needed for the npx refusal case`,
  );
  return { kind: "exec", file: executable };
}

function runCmdLine(file, args, options) {
  const line = [file, ...args]
    .map((token) => `"${String(token).replace(/"/g, '\\"')}"`)
    .join(" ");
  const comspec = process.env.ComSpec || "cmd.exe";
  return spawnSync(comspec, ["/d", "/s", "/c", `"${line}"`], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

function spawnInvocation(invocation, args, options) {
  if (invocation.kind === "node") {
    return spawnSync(invocation.file, [...invocation.prefix, ...args], options);
  }
  if (IS_WINDOWS && /\.(?:cmd|bat)$/i.test(invocation.file)) {
    return runCmdLine(invocation.file, args, options);
  }
  return spawnSync(invocation.file, args, options);
}

function spawnExecutable(file, args, options) {
  if (IS_WINDOWS && /\.(?:cmd|bat)$/i.test(file)) {
    return runCmdLine(file, args, options);
  }
  return spawnSync(file, args, options);
}

function outputOf(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

function runNpm(invocation, args, env, cwd, label = "npm") {
  const result = spawnInvocation(invocation, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  requireThat(
    result.error === undefined,
    `${label} ${args.join(" ")} could not start: ${result.error?.message}`,
  );
  requireThat(
    result.status === 0,
    `${label} ${args.join(" ")} exited ${result.status}: ${outputOf(result)}`,
  );
  return result;
}

// ---------------------------------------------------------------------------
// The real folder of the npm under test
// ---------------------------------------------------------------------------

/** The command Core will find for npm, in the folder --npm names. */
function realNpmCommand(input) {
  const npmPath = existsSync(input) ? resolve(input) : findOnPath(input);
  requireThat(
    npmPath !== null,
    `--npm ${JSON.stringify(input)} does not exist and is not on PATH`,
  );
  const command = join(dirname(npmPath), IS_WINDOWS ? "npm.cmd" : "npm");
  requireThat(
    isFile(command),
    `--npm must name the npm command in its real folder; there is no ${command}`,
  );
  return command;
}

/** Another opum* command on a case's PATH would stand in for the one under test. */
function requireNoOpumCommands(dir) {
  const found = readdirSync(dir).filter((name) => /^opum(?:[-.]|$)/i.test(name));
  requireThat(
    found.length === 0,
    `${dir} already holds ${found.join(", ")}; stopping because it is on the PATH of each case`,
  );
}

// ---------------------------------------------------------------------------
// Temporary home, real paths, snapshots
// ---------------------------------------------------------------------------

function realish(value) {
  let current = resolve(value);
  const tail = [];
  for (;;) {
    try {
      let combined = realpathSync.native(current);
      for (let index = tail.length - 1; index >= 0; index -= 1) {
        combined = join(combined, tail[index]);
      }
      return combined;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(value);
      tail.push(basename(current));
      current = parent;
    }
  }
}

function normalizedForCompare(value) {
  let normalized = realish(value);
  if (IS_WINDOWS) normalized = normalized.toLowerCase();
  return normalized.replace(/[\\/]+$/, "");
}

function liesInsideHome(home, root) {
  const homeNorm = normalizedForCompare(home);
  const rootNorm = normalizedForCompare(root);
  if (rootNorm === homeNorm) return true;
  const sep = IS_WINDOWS ? "\\" : "/";
  return rootNorm.startsWith(`${homeNorm}${sep}`);
}

function prepareHome(home, registryUrl, defaultRegistry) {
  mkdirSync(home, { recursive: true });
  for (const dir of [
    join(home, "AppData", "Roaming"),
    join(home, "AppData", "Local"),
    join(home, "npm-cache"),
    join(home, "tmp"),
  ])
    mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(home, ".npmrc"),
    [
      `registry=${defaultRegistry}`,
      `@opum-ai:registry=${registryUrl}`,
      "audit=false",
      "fund=false",
      "update-notifier=false",
      "ignore-scripts=true",
      "",
    ].join("\n"),
  );
  writeFileSync(join(home, "global-npmrc"), "");
}

function caseEnvironment(home, prefix, registryUrl, npmDir, globalBin) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      lower.startsWith("npm_config_") ||
      lower.startsWith("npm_package_") ||
      lower.startsWith("npm_lifecycle_")
    )
      continue;
    if (
      ["home", "userprofile", "appdata", "localappdata", "path", "prefix", "tmp", "temp", "tmpdir"].includes(
        lower,
      )
    )
      continue;
    env[key] = value;
  }
  const systemDirs = IS_WINDOWS
    ? [
        join(process.env.SystemRoot || "C:\\Windows", "System32"),
        process.env.SystemRoot || "C:\\Windows",
      ]
    : ["/usr/bin", "/bin"];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TMP: join(home, "tmp"),
    TEMP: join(home, "tmp"),
    TMPDIR: join(home, "tmp"),
    PATH: [npmDir, globalBin, dirname(process.execPath), ...systemDirs].join(delimiter),
    npm_config_prefix: prefix,
    npm_config_cache: join(home, "npm-cache"),
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_globalconfig: join(home, "global-npmrc"),
    npm_config_registry: registryUrl,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_ignore_scripts: "true",
  });
  return env;
}

function installedAt(globalRoot, packageName) {
  const path = join(globalRoot, ...packageName.split("/"), "package.json");
  try {
    return JSON.parse(readFileSync(path, "utf8")).version;
  } catch {
    return null;
  }
}

function snapshotTree(root) {
  const entries = [];
  const walk = (relative) => {
    const dir = relative === "" ? root : join(root, relative);
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        entries.push(`${rel}\0link\0${readlinkSync(full)}`);
      } else if (stats.isDirectory()) {
        entries.push(`${rel}\0dir`);
        walk(rel);
      } else if (stats.isFile()) {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
        entries.push(`${rel}\0file\0${stats.size}\0${hash}`);
      } else {
        entries.push(`${rel}\0other`);
      }
    }
  };
  walk("");
  return entries.join("\n");
}

function otherLetterCase(value) {
  return value.replace(/[A-Za-z]/g, (letter) =>
    letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
  );
}

// ---------------------------------------------------------------------------
// What a started module gets and gives back
// ---------------------------------------------------------------------------

/** Run Core under node itself, so no cmd.exe of this script touches an argument. */
function runCore(globalRoot, args, env, cwd) {
  return spawnSync(
    process.execPath,
    [join(globalRoot, "@opum-ai", "core", "bin", "opum.cjs"), ...args],
    { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
}

function checkPassthrough(globalRoot, env, cwd) {
  for (const code of [0, 1, 7]) {
    const sent = ["--echo-args", "--exit", String(code), ...HOSTILE_ARGS];
    const result = runCore(globalRoot, ["tasks", ...sent], env, cwd);
    requireThat(
      result.status === code,
      `opum tasks --exit ${code} exited ${result.status}: ${outputOf(result)}`,
    );
    requireThat(
      result.stdout === `${JSON.stringify(sent)}\n`,
      `opum tasks did not get the arguments unchanged: ${JSON.stringify(result.stdout)}`,
    );
    requireThat(
      result.stderr === STUB_STDERR,
      `opum tasks' stderr was ${JSON.stringify(result.stderr)}`,
    );
  }
}

/** The real modules, in a new git repository under the case's home. */
function checkRealModules(globalRoot, env, home, versions) {
  const repo = join(home, "tasks-repo");
  mkdirSync(repo, { recursive: true });
  const init = spawnSync(findOnPath("git"), ["init"], { cwd: repo, env, encoding: "utf8" });
  requireThat(init.status === 0, `git init exited ${init.status}: ${outputOf(init)}`);
  const run = (args) => {
    const result = runCore(globalRoot, args, env, repo);
    requireThat(
      result.status === 0,
      `opum ${args.join(" ")} exited ${result.status}: ${outputOf(result)}`,
    );
    return result.stdout;
  };
  run(["tasks", "init", "--name", "Manager detection proof", "--task-id-prefix", "PRF"]);
  const created = JSON.parse(
    run([
      "tasks",
      "task",
      "create",
      HOSTILE_TITLE,
      "--actor",
      "proof",
      "--actor-kind",
      "human",
      "--json",
    ]),
  );
  const id = created.data?.id;
  requireThat(typeof id === "string", `opum tasks task create named no task id: ${JSON.stringify(created)}`);
  const viewed = JSON.parse(run(["tasks", "task", "view", id, "--json"]));
  requireThat(
    viewed.data?.title === HOSTILE_TITLE,
    `the task's title read back as ${JSON.stringify(viewed.data?.title)}`,
  );
  const context = run(["context", "--version"]);
  requireThat(
    context.includes(versions.context),
    `opum context --version printed ${JSON.stringify(context)}`,
  );
}

// ---------------------------------------------------------------------------
// One case: own home, own prefix; install, add, list, update, then refusals
// ---------------------------------------------------------------------------

async function runCase({
  name,
  kind,
  home,
  registryUrl,
  npmInvocation,
  npxInvocation,
  npmCommand,
  coreVersion,
  real,
}) {
  const defaultRegistry = real === null ? registryUrl : PUBLIC_REGISTRY;
  // The pair's version at the start and after `opum update`.
  const from = real === null ? "1.0.0" : real.tasks;
  const to = real === null ? "1.0.1" : real.tasks;
  prepareHome(home, registryUrl, defaultRegistry);
  const prefixReal = join(home, "prefix-real");
  mkdirSync(prefixReal, { recursive: true });
  let prefix;
  if (kind === "custom" || kind === "space") {
    prefix = join(home, kind === "space" ? "My Tools" : "prefix-custom");
    mkdirSync(prefix, { recursive: true });
  } else {
    const link = join(home, "prefix-link");
    symlinkSync(prefixReal, link, IS_WINDOWS ? "junction" : "dir");
    prefix = kind === "case" ? otherLetterCase(link) : link;
  }
  const globalBin = IS_WINDOWS ? prefix : join(prefix, "bin");
  const env = caseEnvironment(home, prefix, defaultRegistry, dirname(npmCommand), globalBin);
  if (real !== null) {
    env.PATH = [env.PATH, dirname(findOnPath("git"))].join(delimiter);
    env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = "proof";
    env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = "proof@example.invalid";
  }

  // The npm the case's PATH gives, which is the one Core will run.
  const versionResult = spawnExecutable(npmCommand, ["--version"], {
    cwd: home,
    env,
    encoding: "utf8",
  });
  requireThat(
    versionResult.status === 0,
    `${npmCommand} --version exited ${versionResult.status}: ${outputOf(versionResult)}`,
  );
  process.stdout.write(
    `manager detection ${name}: npm ${String(versionResult.stdout).trim()} at ${npmCommand}\n`,
  );

  // Before any install: npm root -g must lie inside the temporary home.
  const rootResult = spawnInvocation(npmInvocation, ["root", "-g"], {
    cwd: home,
    env,
    encoding: "utf8",
  });
  requireThat(
    rootResult.status === 0,
    `npm root -g exited ${rootResult.status} in ${home}: ${outputOf(rootResult)}`,
  );
  const rootLines = String(rootResult.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const globalRoot = rootLines[rootLines.length - 1] ?? "";
  requireThat(
    globalRoot.length > 0,
    `npm root -g printed nothing in ${home}; stopping before any install`,
  );
  requireThat(
    liesInsideHome(home, globalRoot),
    `npm root -g printed ${JSON.stringify(globalRoot)}, which is not inside the temporary home ${JSON.stringify(home)}; stopping before any install`,
  );

  // The @opum-ai scope's own registry setting wins over this flag.
  const registryFlag = `--registry=${defaultRegistry}`;
  // Install Core globally from the packed tarball served by the local registry.
  runNpm(
    npmInvocation,
    [
      "install",
      "-g",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      registryFlag,
      `@opum-ai/core@${coreVersion}`,
    ],
    env,
    home,
  );
  // Install Tasks at the starting version from the registry.
  runNpm(
    npmInvocation,
    [
      "install",
      "-g",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      registryFlag,
      `@opum-ai/tasks@${from}`,
    ],
    env,
    home,
  );
  requireThat(
    installedAt(globalRoot, "@opum-ai/core") === coreVersion,
    `Core ${coreVersion} was not installed at ${globalRoot}`,
  );
  requireThat(
    installedAt(globalRoot, "@opum-ai/tasks") === from,
    `Tasks ${from} was not installed at ${globalRoot}`,
  );

  const opumBin = IS_WINDOWS
    ? join(prefix, "opum.cmd")
    : join(prefix, "bin", "opum");
  requireThat(existsSync(opumBin), `the installed opum bin is missing at ${opumBin}`);

  const opum = (args) =>
    spawnExecutable(opumBin, args, {
      cwd: home,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });

  // opum add context pairs to the installed Tasks version.
  const added = opum(["add", "context"]);
  requireThat(
    added.status === 0,
    `opum add context exited ${added.status}: ${outputOf(added)}`,
  );
  requireThat(
    installedAt(globalRoot, "@opum-ai/context") === from,
    `opum add context installed ${installedAt(globalRoot, "@opum-ai/context")}, expected ${from}`,
  );
  requireThat(
    installedAt(globalRoot, "@opum-ai/tasks") === from,
    `opum add context changed Tasks away from ${from}`,
  );

  // opum list shows both at that version.
  const listed = opum(["list"]);
  requireThat(
    listed.status === 0,
    `opum list exited ${listed.status}: ${outputOf(listed)}`,
  );
  for (const module of ["context", "tasks"]) {
    requireThat(
      String(listed.stdout ?? "").includes(`${module} (opum-${module})  ${from}`),
      `opum list did not show ${module} ${from}: ${String(listed.stdout ?? "")}`,
    );
  }

  // The stubs are the real npm's own shims: on Windows a shell script, a .cmd
  // and a .ps1 side by side. `opum <module>` must start each, and the listing
  // must not count the twins as further commands.
  for (const module of ["tasks", "context"]) {
    const names = IS_WINDOWS
      ? [`opum-${module}`, `opum-${module}.cmd`, `opum-${module}.ps1`]
      : [`opum-${module}`];
    for (const file of names) {
      requireThat(existsSync(join(globalBin, file)), `npm wrote no ${file} in ${globalBin}`);
    }
    const started = opum([module, "--version"]);
    const printed = String(started.stdout ?? "").trim();
    requireThat(
      started.status === 0 && (real === null ? printed === from : printed.includes(from)),
      `opum ${module} --version exited ${started.status}, expected ${from}: ${outputOf(started)}`,
    );
  }
  requireThat(
    !String(listed.stdout ?? "").includes("Other opum-* commands"),
    `opum list named further commands: ${String(listed.stdout ?? "")}`,
  );

  if (real === null) checkPassthrough(globalRoot, env, home);
  else checkRealModules(globalRoot, env, home, real);

  // opum update moves the pair together to the registry latest (the real
  // modules are already there).
  const updated = opum(["update"]);
  requireThat(
    updated.status === 0,
    `opum update exited ${updated.status}: ${outputOf(updated)}`,
  );
  requireThat(
    installedAt(globalRoot, "@opum-ai/context") === to,
    `opum update left context at ${installedAt(globalRoot, "@opum-ai/context")}, expected ${to}`,
  );
  requireThat(
    installedAt(globalRoot, "@opum-ai/tasks") === to,
    `opum update left tasks at ${installedAt(globalRoot, "@opum-ai/tasks")}, expected ${to}`,
  );

  const beforeRefusals = snapshotTree(globalRoot);

  // Refusal 1: a local install (project/node_modules/@opum-ai/core).
  const project = join(home, "local-project");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify(
      { name: "ocore74-local-project", version: "0.0.0", private: true },
      null,
      2,
    )}\n`,
  );
  runNpm(
    npmInvocation,
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      registryFlag,
      `@opum-ai/core@${coreVersion}`,
    ],
    env,
    project,
  );
  const localBin = join(
    project,
    "node_modules",
    "@opum-ai",
    "core",
    "bin",
    "opum.cjs",
  );
  requireThat(existsSync(localBin), `the local install has no bin at ${localBin}`);
  for (const [label, args] of [
    ["opum add context", ["add", "context"]],
    ["opum update", ["update"]],
  ]) {
    const local = spawnSync(process.execPath, [localBin, ...args], {
      cwd: home,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    requireThat(
      local.status === 6,
      `local install ${label} exited ${local.status}, expected 6: ${outputOf(local)}`,
    );
    requireThat(
      outputOf(local).includes(OTHER_REFUSAL),
      `local install ${label} refused for another reason: ${outputOf(local)}`,
    );
    requireThat(
      snapshotTree(globalRoot) === beforeRefusals,
      `local install ${label} changed the global folder ${globalRoot}`,
    );
  }

  // Refusal 2: an npx cache install (npm-cache/_npx/<hash>/node_modules/@opum-ai/core).
  requireThat(
    npxInvocation !== null,
    "npx was not found for the npx refusal case",
  );
  for (const [label, args] of [
    ["opum add context", ["add", "context"]],
    ["opum update", ["update"]],
  ]) {
    const npx = spawnInvocation(
      npxInvocation,
      ["--yes", "--package=@opum-ai/core", "--", "opum", ...args],
      {
        cwd: home,
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    requireThat(
      npx.status === 6,
      `npx install ${label} exited ${npx.status}, expected 6: ${outputOf(npx)}`,
    );
    requireThat(
      outputOf(npx).includes(OTHER_REFUSAL),
      `npx install ${label} refused for another reason: ${outputOf(npx)}`,
    );
    requireThat(
      snapshotTree(globalRoot) === beforeRefusals,
      `npx install ${label} changed the global folder ${globalRoot}`,
    );
  }

  process.stdout.write(`manager detection ${name}: PASS\n`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  let core = null;
  let npm = null;
  let modules = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--core") core = argv[index + 1] ?? null;
    else if (arg === "--npm") npm = argv[index + 1] ?? null;
    else if (arg === "--modules" && argv[index + 1] !== undefined) modules = argv[index + 1];
    else throw new CheckError(`unknown argument ${JSON.stringify(arg)}`);
    index += 1;
  }
  requireThat(
    core !== null && npm !== null,
    "usage: node scripts/prove-manager-detection.mjs --core <packed tarball> --npm <the npm command> [--modules <dir>]",
  );
  return { core: resolve(core), npm, modules: modules === null ? null : resolve(modules) };
}

/** The real pair's versions from --modules, or null without it. */
function realVersions(dir) {
  if (dir === null) return null;
  const modules = readModuleTarballs(dir);
  const tasks = modules.get("@opum-ai/tasks")?.version;
  const context = modules.get("@opum-ai/context")?.version;
  requireThat(
    typeof tasks === "string" && typeof context === "string",
    `--modules ${dir} holds no tarball of @opum-ai/tasks or of @opum-ai/context`,
  );
  requireThat(
    tasks === context,
    `--modules holds Tasks ${tasks} and Context ${context}; the pair must be one version`,
  );
  const git = findOnPath("git");
  requireThat(git !== null, "--modules needs git on PATH");
  requireNoOpumCommands(dirname(git));
  return { tasks, context };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  requireThat(
    existsSync(args.core),
    `--core ${JSON.stringify(args.core)} does not exist`,
  );
  const { manifest: coreManifest } = readCandidateTarball(readFileSync(args.core));
  requireThat(
    coreManifest.name === "@opum-ai/core",
    `--core tarball names ${JSON.stringify(coreManifest.name)}, not @opum-ai/core`,
  );
  requireThat(
    typeof coreManifest.version === "string" && coreManifest.version.length > 0,
    "--core tarball has no version",
  );
  const npmCommand = realNpmCommand(args.npm);
  requireNoOpumCommands(dirname(npmCommand));
  requireNoOpumCommands(dirname(process.execPath));
  const npmInvocation = resolveNpm(args.npm);
  const npxInvocation = resolveNpx(args.npm, npmInvocation);
  const real = realVersions(args.modules);

  const work = mkdtempSync(join(tmpdir(), "opum-manager-detection-"));
  let registry = null;
  try {
    const configPath = join(work, "registry-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ coreTarball: args.core, coreManifest, modulesDir: args.modules }, null, 2),
    );
    registry = await startRegistry(configPath);

    const cases = [
      { name: "custom prefix", kind: "custom" },
      { name: "prefix with a space", kind: "space" },
      {
        name: IS_WINDOWS
          ? "prefix through a junction"
          : "prefix through a symlink",
        kind: "link",
      },
    ];
    if (IS_WINDOWS) {
      cases.push({
        name: "prefix through a junction (other letter case)",
        kind: "case",
      });
    }

    let passed = 0;
    for (let index = 0; index < cases.length; index += 1) {
      const entry = cases[index];
      const home = join(work, `case-${index}-home`);
      await runCase({
        name: entry.name,
        kind: entry.kind,
        home,
        registryUrl: registry.url,
        npmInvocation,
        npxInvocation,
        npmCommand,
        coreVersion: coreManifest.version,
        real,
      });
      passed += 1;
    }
    process.stdout.write(`MANAGER DETECTION: ALL ${passed} PASS\n`);
    return 0;
  } finally {
    if (registry !== null) await registry.stop();
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--serve-registry") {
  serveRegistry(process.argv[3]).catch((error) => {
    process.stderr.write(
      `manager detection registry FAILED: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
} else {
  // Failed until the PASS line is printed, even if main never settles.
  process.exitCode = 1;
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(
        `manager detection FAILED: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
