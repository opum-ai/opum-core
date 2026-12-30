import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";

import { main, type LauncherDeps } from "../src/cli.js";
import { isNewerVersion, planAdd, updateAll, type InstallerDeps, type VersionInfo } from "../src/installer/install.js";
import { KNOWN_MODULES } from "../src/modules/known-modules.js";

// OCORE-81 (plan 2.14, S17): `opum update` names a newer Core and installs none,
// `planAdd` is `opum add` without the install, and K1 to K3 stay for opum-e2e.

const CORE = "@opum-ai/core";
const CONTEXT = "@opum-ai/context";
const TASKS = "@opum-ai/tasks";

const lines = (latest: string, current: string, command = "npm install -g --no-force") =>
  `Opum Core ${latest} is out, and you have ${current}. opum update doesn't update Core itself. Run:\n` +
  `  ${command} @opum-ai/core@latest\n`;

function io() {
  const state = { out: "", err: "" };
  const to = (key: "out" | "err") => ({ write: (chunk: string) => void (state[key] += chunk) });
  return { state, stdout: to("out"), stderr: to("err") };
}

function fake(
  installed: Record<string, string>,
  latest: Record<string, VersionInfo | null>,
  options: { manager?: "npm" | "bun"; install?: number; refused?: boolean; platform?: NodeJS.Platform } = {},
) {
  const runs: (readonly string[])[] = [];
  const asked: string[] = [];
  const deps: InstallerDeps = {
    platform: options.platform ?? "linux",
    detect: () =>
      options.refused
        ? { ok: false, kind: "pnpm", detail: "/fake" }
        : { ok: true, manager: options.manager ?? "npm" },
    globalRoot: () => "/fake/global",
    run: (_manager, args) => {
      runs.push(args);
      return { status: options.install ?? 0, stdout: "installed\n", stderr: "" };
    },
    versionInfo: (_manager, name) => {
      asked.push(name);
      return latest[name] ?? null;
    },
    installedVersion: (_manager, name) => installed[name] ?? null,
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  return { deps, runs, asked };
}

const at = (version: string, deprecated = false): VersionInfo => ({ version, deprecated });

const PAIR = { [CONTEXT]: at("1.0.2"), [TASKS]: at("1.0.2") };
test("a newer Core is named after the normal output, with the manager's command, and is not installed", () => {
  for (const [manager, platform, command] of [
    ["npm", "linux", "npm install -g --no-force"],
    ["npm", "win32", "npm.cmd install -g --no-force"],
    ["bun", "linux", "bun add -g"],
    ["bun", "win32", "bun add -g"],
  ] as const) {
    const out = io();
    const d = fake(
      { [CORE]: "1.0.3", [CONTEXT]: "1.0.0", [TASKS]: "1.0.0" },
      { ...PAIR, [CORE]: at("1.0.4") },
      { manager, platform },
    );
    expect(updateAll(out, d.deps)).toBe(0);
    expect(out.state).toEqual({ out: `installed\n${lines("1.0.4", "1.0.3", command)}`, err: "" });
    expect(d.runs).toHaveLength(1);
    expect(d.runs.flat().join(" ")).not.toContain(CORE);
  }
});

test("the Core line leaves every outcome's exit code as it was", () => {
  const core = { [CORE]: "1.0.3" };
  const pair = { ...core, [CONTEXT]: "1.0.0", [TASKS]: "1.0.0" };
  const newer = { [CORE]: at("1.0.4") };
  const old = { ...newer, [CONTEXT]: at("0.9.0"), [TASKS]: at("0.9.0") };
  const cases: [number, ReturnType<typeof fake>][] = [
    [0, fake(core, newer)],
    [0, fake({ ...core, "@opum-ai/lore": "0.15.1" }, newer)],
    [6, fake(pair, old)],
    [7, fake(pair, { ...PAIR, ...newer }, { install: 7 })],
  ];
  for (const [code, d] of cases) {
    const out = io();
    expect(updateAll(out, d.deps)).toBe(code);
    expect(out.state.out.endsWith(lines("1.0.4", "1.0.3"))).toBe(true);
  }
  // A refused package manager: no version is asked for.
  const refused = fake(core, newer, { refused: true });
  expect([updateAll(io(), refused.deps), refused.asked]).toEqual([6, []]);
});

test("no line unless a readable, usable newer version is known", () => {
  const own = { [CORE]: "1.0.3" };
  const cases: [Record<string, string>, VersionInfo | null][] = [
    [own, null],
    [own, at("1.0.3")],
    [own, at("1.0.2")],
    [own, at("1.0.4", true)],
    [own, at("latest")],
    [{}, at("1.0.4")],
    [{ [CORE]: "1.0\n" }, at("1.0.4")],
  ];
  for (const [installed, latest] of cases) {
    const out = io();
    expect(updateAll(out, fake(installed, { [CORE]: latest }).deps)).toBe(0);
    expect(out.state).toEqual({ out: "opum: no Core-known modules are installed\n", err: "" });
  }
});

test("a product version that could not be read leaves Core unasked and the result as it was", () => {
  const out = io();
  const d = fake({ [CORE]: "1.0.3", [CONTEXT]: "1.0.0", [TASKS]: "1.0.0" }, { [CORE]: at("1.0.4") });
  expect(updateAll(out, d.deps)).toBe(1);
  expect(d.asked).not.toContain(CORE);
  expect(out.state.out).toBe("");
  expect(out.state.err).toStartWith(`opum: could not read a registry version for ${CONTEXT}`);
});

test("opum list says nothing about a newer Core", () => {
  const out = io();
  const d = fake({ [CORE]: "1.0.3" }, { [CORE]: at("1.0.4") });
  expect(main(["list"], out, launcher, d.deps)).toBe(0);
  const modules = KNOWN_MODULES.map((module) => `  ${module.id} (${module.command})  not installed\n`);
  expect(out.state).toEqual({ out: `Opum modules:\n${modules.join("")}`, err: "" });
  expect(d.asked).toEqual([]);
});

test("isNewerVersion follows semver precedence", () => {
  const ascending = [
    "0.9.9", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2",
    "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.9", "1.0.10", "1.2.0", "1.10.0", "2.0.0",
  ];
  ascending.forEach((low, i) =>
    ascending.forEach((high, j) => expect(isNewerVersion(high, low), `${high} after ${low}`).toBe(j > i)),
  );
  expect(isNewerVersion("1.0.0+b", "1.0.0+a")).toBe(false);
});

test("planAdd finds the version or refuses it, and installs nothing", () => {
  const out = io();
  const d = fake({ [CONTEXT]: "1.0.1" }, { [TASKS]: at("1.0.1") });
  expect(planAdd("tasks", out, d.deps)).toEqual({
    ok: true,
    product: KNOWN_MODULES.find((module) => module.id === "tasks")!,
    manager: "npm",
    version: "1.0.1",
    args: ["install", "-g", "--no-force", "--ignore-scripts", `${TASKS}@1.0.1`],
  });
  expect(out.state).toEqual({ out: "", err: "" });
  const bad = fake({}, { [TASKS]: at("1.0.2", true) });
  expect(planAdd("tasks", out, bad.deps)).toEqual({ ok: false, exitCode: 6 });
  expect(out.state.err).toContain("the registry marks it deprecated");
  expect([...d.runs, ...bad.runs]).toEqual([]);
});

const launcher: LauncherDeps = {
  resolve: () => null,
  detect: () => null,
  list: () => [],
  run: () => ({ status: 0, signal: null }),
  rethrowSignal: () => 1,
};

test("K1, K2, K3: the outputs opum-e2e reads", () => {
  const unknown = io();
  expect(main(["add", "zzz-not-a-module"], unknown, launcher, fake({}, {}, { refused: true }).deps)).toBe(1);
  expect(unknown.state.err).toContain("unknown module");

  const bare = io();
  expect(main([], bare, launcher, fake({ [CORE]: "1.0.3" }, { [CORE]: at("1.0.4") }).deps)).toBe(0);
  const modules = KNOWN_MODULES.map((module) => `  ${module.id} (${module.command})  not installed\n`);
  expect(bare.state).toEqual({ out: `Opum modules:\n${modules.join("")}`, err: "" });

  const remove = io();
  expect(main(["remove"], remove, launcher, fake({}, {}).deps)).toBe(2);
  expect(remove.state.err).toContain("not implemented");
});

/** Run a program without blocking, so that the registry in this process can answer it. */
function capture(file: string, args: string[], env: Record<string, string>, cwd: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// The real npm, with its global folder, home, cache and config all in a
// temporary folder, against a registry on this machine only.
test.skipIf(process.platform === "win32")(
  "opum update against a local registry: a newer Core gives the two lines; no Core there gives none",
  async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore81-")));
    const requests: string[] = [];
    let registryCore: string | null = null;
    let silent = false;
    const server = createServer((request, response) => {
      const path = decodeURIComponent(request.url ?? "");
      requests.push(`${request.method} ${path}`);
      if (silent) return;
      response.setHeader("Content-Type", "application/json");
      if (path !== `/${CORE}` || registryCore === null) {
        response.statusCode = 404;
        response.end('{"error":"Not found"}');
        return;
      }
      const version = registryCore;
      const versions = { [version]: { name: CORE, version, dist: { tarball: "http://127.0.0.1:9/no.tgz" } } };
      response.end(JSON.stringify({ name: CORE, "dist-tags": { latest: version }, versions }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      const repository = join(__dirname, "..");
      const prefix = join(base, "prefix");
      const core = join(prefix, "lib", "node_modules", "@opum-ai", "core");
      const home = join(base, "home");
      mkdirSync(core, { recursive: true });
      mkdirSync(home);
      cpSync(join(repository, "bin"), join(core, "bin"), { recursive: true });
      writeFileSync(join(core, "package.json"), JSON.stringify({ name: CORE, version: "1.0.3" }));
      writeFileSync(join(base, "npmrc"), "");

      const node = Bun.which("node")!;
      const npm = Bun.which("npm")!;
      const env = {
        HOME: home,
        PATH: [dirname(npm), dirname(node), "/usr/bin", "/bin"].join(delimiter),
        npm_config_prefix: prefix,
        npm_config_cache: join(base, "cache"),
        npm_config_userconfig: join(base, "npmrc"),
        npm_config_registry: `http://127.0.0.1:${address.port}/`,
        npm_config_fetch_retries: "0",
        npm_config_update_notifier: "false",
      };
      // Before anything else: npm's global folder is the temporary one.
      const root = await capture(npm, ["root", "-g"], env, home);
      console.log(`npm ${npm}, global folder ${root.stdout.trim()}`);
      expect({ inside: root.stdout.trim().startsWith(base + sep), stderr: root.stderr }).toEqual({ inside: true, stderr: "" });

      const tsc = join(repository, "node_modules", "typescript", "bin", "tsc");
      const built = await capture(node, [tsc, "-p", join(repository, "tsconfig.build.json"), "--outDir", join(core, "dist")], env, repository);
      expect(built).toEqual({ status: 0, stdout: "", stderr: "" });

      const update = () => capture(node, [join(core, "bin", "opum.cjs"), "update"], env, home);
      const none = "opum: no Core-known modules are installed\n";

      registryCore = "1.0.4";
      expect(await update()).toEqual({ status: 0, stdout: none + lines("1.0.4", "1.0.3"), stderr: "" });
      expect(requests).toEqual([`GET /${CORE}`]);
      expect(JSON.parse(readFileSync(join(core, "package.json"), "utf8")).version).toBe("1.0.3");

      registryCore = null;
      requests.length = 0;
      rmSync(join(base, "cache"), { recursive: true, force: true });
      expect(await update()).toEqual({ status: 0, stdout: none, stderr: "" });
      expect(requests).toEqual([`GET /${CORE}`]);

      // A registry that never answers, then one that refuses (with npm's own
      // retries): the lookup is given up, and update ends as it did.
      const limited = async () => {
        const from = Date.now();
        expect(await update()).toEqual({ status: 0, stdout: none, stderr: "" });
        return Date.now() - from;
      };
      silent = true;
      const waited = await limited();
      expect(waited).toBeGreaterThan(9_000);
      expect(waited).toBeLessThan(30_000);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      delete (env as Partial<typeof env>).npm_config_fetch_retries;
      expect(await limited()).toBeLessThan(30_000);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
  120_000,
);
