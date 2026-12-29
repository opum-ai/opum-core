import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";

import { realInstallerDeps, updateAll, type InstallerDeps } from "../src/installer/install.js";

// OCORE-91: the version lookups of `opum update` share one limit of 40 s.

const CONTEXT = "@opum-ai/context";
const TASKS = "@opum-ai/tasks";
const TRACKER = "@opum-ai/tracker";
const CORE = "@opum-ai/core";

/** Every product and Core installed; each lookup takes its next number of seconds. */
function update(...seconds: number[]) {
  return updateWith(undefined, ...seconds);
}

/** As update(); Context's lookup gives `first` where one is passed. */
function updateWith(first: { answer: null | undefined } | undefined, ...seconds: number[]) {
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const asked: [string, number | undefined][] = [];
  const runs: (readonly string[])[] = [];
  let out = "";
  let err = "";
  const deps: InstallerDeps = {
    platform: "linux",
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: (_manager, args) => {
      runs.push(args);
      // A long install, which the lookups after it don't pay for.
      now += 120_000;
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (_manager, name, _version, limit) => {
      asked.push([name, limit]);
      now += (seconds[asked.length - 1] ?? 0) * 1_000;
      if (first !== undefined && asked.length === 1) return first.answer;
      return { version: name === CORE ? "1.0.4" : "1.0.2", deprecated: false };
    },
    installedVersion: (_manager, name) => (name === CORE ? "1.0.3" : "1.0.0"),
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  try {
    const code = updateAll(
      { stdout: { write: (c) => void (out += c) }, stderr: { write: (c) => void (err += c) } },
      deps,
    );
    return { code, asked, runs, out, err };
  } finally {
    clock.mockRestore();
  }
}

test("the next step follows a failed lookup, not an answer that can't be read", () => {
  const refusal = `opum: could not read a registry version for ${CONTEXT} from npm; refusing\n`;
  expect(updateWith({ answer: null }).err).toBe(`${refusal}Check your connection, then run opum update again.\n`);
  expect(updateWith({ answer: undefined }).err).toBe(refusal);
});

test("a slow connection, 8 s an answer, still updates; installs don't count", () => {
  const { code, asked, out } = update(8, 8, 8, 8);
  expect(asked).toEqual([CONTEXT, TASKS, TRACKER, CORE].map((name) => [name, 10_000]));
  expect(code).toBe(0);
  expect(out).toContain("Opum Core 1.0.4 is out");
});

test("each lookup gets at most 10 s of what is left of 40 s", () => {
  expect(update(17, 16, 0).asked).toEqual([
    [CONTEXT, 10_000],
    [TASKS, 10_000],
    [TRACKER, 7_000],
    [CORE, 7_000],
  ]);
});

test("a product there is no time left for fails like any unread one, and nothing is installed", () => {
  const { code, asked, runs, err } = update(34, 6);
  expect(asked).toEqual([
    [CONTEXT, 10_000],
    [TASKS, 6_000],
  ]);
  expect([code, runs]).toEqual([1, []]);
  expect(err).toBe(
    `opum: could not read a registry version for ${TRACKER} from npm; refusing\nCheck your connection, then run opum update again.\n`,
  );
});

test.skipIf(process.platform === "win32")("only a timed npm lookup gives the manager its own limits", () => {
  for (const [manager, plain, timed] of [
    ["npm", `view -g ${CONTEXT} version deprecated --json`,
      " --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=500 --fetch-timeout=4000"],
    ["bun", `pm view -g ${CONTEXT} --json`, ""],
    ["pnpm", `view --registry=https://registry.npmjs.org/ ${CONTEXT} version deprecated --json`, ""],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "ocore91-"));
    const record = join(dir, "args");
    writeFileSync(join(dir, manager), `#!/bin/sh\necho "$@" >> "${record}"\necho 'no json'\n`);
    chmodSync(join(dir, manager), 0o755);
    const deps = realInstallerDeps({ packageRoot: dir, path: dir });
    // An answer that can't be read is not a failed lookup.
    expect(deps.versionInfo(manager, CONTEXT, undefined, 4_000)).toBeUndefined();
    deps.versionInfo(manager, CONTEXT);
    expect(readFileSync(record, "utf8").split("\n")).toEqual([plain + timed, plain, ""]);
  }
});

// The real npm, with its global folder, home, cache and config all in a
// temporary folder, against a registry on this machine that answers 503 once.
test.skipIf(process.platform === "win32")(
  "one 503 and then an answer: the lookup succeeds",
  async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore91-")));
    let requests = 0;
    const server = createServer((request, response) => {
      // Core's own newer-version lookup comes after, and is not counted.
      if (request.url?.includes("tracker") && ++requests === 1) return void response.writeHead(503).end();
      response.setHeader("Content-Type", "application/json");
      const version = "0.9.0";
      const versions = { [version]: { name: TRACKER, version, dist: { tarball: "http://127.0.0.1:9/no.tgz" } } };
      response.end(JSON.stringify({ name: TRACKER, "dist-tags": { latest: version }, versions }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const repository = join(__dirname, "..");
      const prefix = join(base, "prefix");
      const scope = join(prefix, "lib", "node_modules", "@opum-ai");
      const core = join(scope, "core");
      mkdirSync(join(scope, "tracker"), { recursive: true });
      mkdirSync(core);
      mkdirSync(join(base, "home"));
      writeFileSync(join(scope, "tracker", "package.json"), JSON.stringify({ name: TRACKER, version: "1.0.0" }));
      cpSync(join(repository, "bin"), join(core, "bin"), { recursive: true });
      writeFileSync(join(core, "package.json"), JSON.stringify({ name: CORE, version: "1.0.3" }));
      writeFileSync(join(base, "npmrc"), "");
      const node = Bun.which("node")!;
      const npm = Bun.which("npm")!;
      const env = {
        HOME: join(base, "home"),
        PATH: [dirname(npm), dirname(node), "/usr/bin", "/bin"].join(delimiter),
        npm_config_prefix: prefix,
        npm_config_cache: join(base, "cache"),
        npm_config_userconfig: join(base, "npmrc"),
        npm_config_registry: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
        npm_config_update_notifier: "false",
      };
      const run = (file: string, args: string[]) =>
        new Promise<{ status: number | null; stdout: string }>((resolve) => {
          const child = spawn(file, args, { env, cwd: base, stdio: ["ignore", "pipe", "ignore"] });
          let stdout = "";
          child.stdout!.on("data", (chunk) => (stdout += chunk));
          child.on("close", (status) => resolve({ status, stdout }));
        });
      // Before anything else: npm's global folder is the temporary one.
      const root = (await run(npm, ["root", "-g"])).stdout.trim();
      console.log(`npm ${npm}, global folder ${root}`);
      expect(root.startsWith(base + sep)).toBe(true);
      const tsc = join(repository, "node_modules", "typescript", "bin", "tsc");
      const built = await run(node, [tsc, "-p", join(repository, "tsconfig.build.json"), "--outDir", join(core, "dist")]);
      expect(built.status).toBe(0);
      const update = await run(node, [join(core, "bin", "opum.cjs"), "update"]);
      // Below the floor: the answer was read, and nothing is installed.
      expect([update.status, requests]).toEqual([6, 2]);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
  60_000,
);

test("a failed install names the products and the command to try again", () => {
  for (const [stderr, above] of [["npm ERR\n", " (its message is above)"], ["", ""]] as const) {
    let err = "";
    const code = updateAll(
      { stdout: { write: () => {} }, stderr: { write: (c) => void (err += c) } },
      {
        detect: () => ({ ok: true, manager: "npm" }),
        globalRoot: () => "/fake/global",
        run: () => ({ status: 7, stdout: "", stderr }),
        versionInfo: () => ({ version: "1.0.2", deprecated: false }),
        installedVersion: (_manager, name) => (name === CORE ? null : "1.0.0"),
        listOnPath: () => [],
        detectPresence: () => null,
        commandVersion: () => null,
        executableOnPath: () => false,
      },
    );
    expect(code).toBe(7);
    expect(err).toBe(
      `${stderr}opum: Opum Context and Opum Tasks: npm ended with an error${above}. To try again:\n    opum update\n` +
        "Opum Tracker was not tried, because the update before it failed.\n",
    );
  }
});

test("a product not tried after a failed install is named", () => {
  let err = "";
  const deps: InstallerDeps = {
    platform: "linux",
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: () => ({ status: 1, stdout: "", stderr: "" }),
    versionInfo: () => ({ version: "1.0.2", deprecated: false }),
    installedVersion: () => "1.0.0",
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  updateAll({ stdout: { write: () => {} }, stderr: { write: (c) => void (err += c) } }, deps);
  expect(err.split("\n").filter((line) => line.includes("was not tried"))).toEqual([
    "Opum Tracker was not tried, because the update before it failed.",
  ]);
});

// What npm 12.2.2 and bun 1.5 print for each, cut to the line that tells them apart.
test.skipIf(process.platform === "win32")("only a failure of the network is one", () => {
  for (const [said, network] of [
    ["npm error code ECONNREFUSED", true],
    // As npm writes it with `color=always`.
    ["npm \u001b[31merror\u001b[39m \u001b[94mcode\u001b[39m ECONNREFUSED", true],
    ["npm error code ENOTFOUND", true],
    ["npm error code E500", true],
    ["npm error code E503", true],
    ["npm error code FETCH_ERROR\nnpm error network timeout at: http://127.0.0.1/", true],
    ["ConnectionRefused: could not send the request to the registry", true],
    ["DNSResolveFailed: could not send the request to the registry", true],
    ["503 Service Unavailable: http://127.0.0.1/x", true],
    ["npm error code E404", false],
    ["npm error code E401", false],
    ["npm error code E403", false],
    ["npm error code FETCH_ERROR\nnpm error invalid json response body", false],
    ["404 Not Found: http://127.0.0.1/x", false],
    ["401 Unauthorized: http://127.0.0.1/x", false],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "ocore91-"));
    writeFileSync(join(dir, "npm"), `#!/bin/sh\ncat <<'END' >&2\n${said}\nEND\nexit 1\n`);
    chmodSync(join(dir, "npm"), 0o755);
    const deps = realInstallerDeps({ packageRoot: dir, path: `${dir}${delimiter}/bin` });
    let shown: string | undefined;
    expect(deps.versionInfo("npm", CONTEXT, undefined, 4_000, (text) => (shown = text))).toBeNull();
    expect([said, shown]).toEqual([said, network ? undefined : `${said}\n`]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal that isn't the network's shows the manager's message and no advice", () => {
  let err = "";
  const deps: InstallerDeps = {
    platform: "linux",
    detect: () => ({ ok: true, manager: "npm" }),
    globalRoot: () => "/fake/global",
    run: () => ({ status: 0, stdout: "", stderr: "" }),
    versionInfo: (_manager, _name, _version, _limit, notNetwork) => {
      notNetwork?.("npm error code E404\n");
      return null;
    },
    installedVersion: () => "1.0.0",
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: () => null,
    executableOnPath: () => false,
  };
  updateAll({ stdout: { write: () => {} }, stderr: { write: (c) => void (err += c) } }, deps);
  expect(err).toBe(`npm error code E404\nopum: could not read a registry version for ${CONTEXT} from npm; refusing\n`);
});

test("the manager's message is shown without control characters, and cut", () => {
  const shown = (said: string): string => {
    let err = "";
    updateAll(
      { stdout: { write: () => {} }, stderr: { write: (c) => void (err += c) } },
      {
        detect: () => ({ ok: true, manager: "npm" }),
        globalRoot: () => "/fake/global",
        run: () => ({ status: 0, stdout: "", stderr: "" }),
        versionInfo: (_manager, _name, _version, _limit, notNetwork) => {
          notNetwork?.(said);
          return null;
        },
        installedVersion: () => "1.0.0",
        listOnPath: () => [],
        detectPresence: () => null,
        commandVersion: () => null,
        executableOnPath: () => false,
      },
    );
    return err.slice(0, err.indexOf("opum: could not read"));
  };
  expect(shown("\u001b[31mred\u001b[39m\tx\u0007\r\n\u202ey\n")).toBe("red x\ny\n");
  expect(shown("x".repeat(300_000))).toBe(`${"x".repeat(2_000)}\n`);
});

test.skipIf(process.platform === "win32")("our own limit counts as the network", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore91-"));
  writeFileSync(join(dir, "npm"), "#!/bin/sh\nexec sleep 5\n");
  chmodSync(join(dir, "npm"), 0o755);
  const deps = realInstallerDeps({ packageRoot: dir, path: `${dir}${delimiter}/bin` });
  let shown: string | undefined;
  expect(deps.versionInfo("npm", CONTEXT, undefined, 300, (text) => (shown = text))).toBeNull();
  expect(shown).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});
