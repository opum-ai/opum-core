import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";

import { main, type LauncherDeps } from "../src/cli.js";
import { detectManager, runExecutable, runManager } from "../src/installer/package-manager.js";
import {
  findExecutable,
  listOpumCommandsOnPath,
  planLaunch,
  refusedCommand,
  resolveLauncherCommand,
} from "../src/launcher/presence.js";
import {
  childEnvironment,
  startFolderGone,
  startProgram,
  type LookupEnv,
} from "../src/launcher/start-program.js";

/**
 * The rule for starting programs, case by case. Every folder here is made up
 * below the temporary folder: a home, projects and folders outside them.
 */

const windows = process.platform === "win32";
const posixTest = test.skipIf(windows);
const windowsTest = test.skipIf(!windows);
const macTest = test.skipIf(process.platform !== "darwin");

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tree() {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-lookup-"));
  made.push(base);
  const dir = (...parts: string[]): string => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const home = dir("users", "me");
  const project = dir("users", "me", "work", "project");
  mkdirSync(join(project, ".git"));
  return { base, dir, home, project, outside: dir("tools") };
}

/** A program that prints its PATH, the kept PATH and its arguments. */
function program(folder: string, name: string): string {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(
    path,
    '#!/bin/sh\nprintf \'%s\\n\' "$PATH" "${OPUM_ORIGINAL_PATH-unset}" "$@"\n',
  );
  chmodSync(path, 0o755);
  return path;
}

function lookupEnv(at: { home: string; project: string }, ...path: string[]): LookupEnv {
  return { path: path.join(delimiter), home: at.home, startFolder: at.project };
}

/** A link at `path`, with its folder. */
function link(target: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

function refusal(name: string, folder: string): string {
  return `${name} was found only in ${folder}, and Opum doesn't start programs from there; install ${name} globally.`;
}

function moduleRefusal(id: string, folder: string): string {
  return `opum-${id} was found only in ${folder}, and Opum doesn't start programs from there; install it globally with npm install -g --no-force @opum-ai/${id}, or run it with npx @opum-ai/${id}.`;
}

/** A package in `node_modules/@opum-ai`, with one command. */
function ourPackage(modules: string, id: string, name = `@opum-ai/${id}`): string {
  const root = join(modules, "@opum-ai", id);
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, bin: { [`opum-${id}`]: "bin/start.cjs" } }),
  );
  writeFileSync(
    join(root, "bin", "start.cjs"),
    'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
  );
  return join(root, "bin", "start.cjs");
}

function captured() {
  const state = { out: "", err: "" };
  return {
    state,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
}

function launcher(parts: Partial<LauncherDeps>): LauncherDeps {
  return {
    resolve: () => null,
    detect: () => null,
    list: () => [],
    run: () => ({ status: 0, signal: null }),
    rethrowSignal: () => 143,
    ...parts,
  };
}

posixTest("1: program in the project root, bin, .bin", () => {
  const at = tree();
  for (const folder of [".", "bin", ".bin", "node_modules/.bin"]) {
    const path = join(at.project, folder);
    program(path, "git");
    expect(findExecutable("git", lookupEnv(at, path))).toBeNull();
    expect(refusedCommand("git", lookupEnv(at, path))).toBe(refusal("git", path));
  }
  program(join(at.project, "bin"), "opum-extra");
  expect(listOpumCommandsOnPath(lookupEnv(at, join(at.project, "bin")))).toEqual([]);
});

posixTest("2: empty, . and relative PATH entries", () => {
  const at = tree();
  program(at.outside, "git");
  const env = lookupEnv(at, "", ".", relative(process.cwd(), at.outside));
  expect(findExecutable("git", env)).toBeNull();
  expect(refusedCommand("git", env)).toBeNull();
  expect(childEnvironment(env, false, { PATH: env.path }).PATH).toBe("");
});

posixTest("3: outside folder that links into the project", () => {
  const at = tree();
  program(join(at.project, "bin"), "git");
  const linked = link(join(at.project, "bin"), join(at.outside, "link"));
  expect(findExecutable("git", lookupEnv(at, linked))).toBeNull();
});

posixTest("4: outside link to a file in the project", () => {
  const at = tree();
  symlinkSync(program(at.project, "git"), join(at.outside, "git"));
  expect(findExecutable("git", lookupEnv(at, at.outside))).toBeNull();
});

posixTest("5: same program outside starts, arguments intact", () => {
  const at = tree();
  program(at.project, "git");
  const file = program(at.outside, "git");
  const env = lookupEnv(at, at.project, at.outside);
  expect(findExecutable("git", env)).toBe(file);
  const result = startProgram(file, ["a b", "c&d", ""], {}, env);
  expect(result.stdout.split("\n").slice(2, 5)).toEqual(["a b", "c&d", ""]);
});

posixTest("6: started in a subfolder, .git as folder and as file", () => {
  for (const kind of ["folder", "file"]) {
    const at = tree();
    if (kind === "file") {
      rmSync(join(at.project, ".git"), { recursive: true });
      writeFileSync(join(at.project, ".git"), "gitdir: elsewhere\n");
    }
    program(join(at.project, "bin"), "git");
    const below = join(at.project, "src", "deep");
    mkdirSync(below, { recursive: true });
    const env = { ...lookupEnv(at, join(at.project, "bin")), startFolder: below };
    expect({ kind, hit: findExecutable("git", env) }).toEqual({ kind, hit: null });
  }
});

posixTest("7: .git in home or above is not the project", () => {
  for (const where of ["home", "above"]) {
    const at = tree();
    mkdirSync(join(where === "home" ? at.home : dirname(at.home), ".git"));
    const start = at.dir("users", "me", "notes");
    const file = program(join(at.home, "bin"), "git");
    const env = { ...lookupEnv(at, join(at.home, "bin")), startFolder: start };
    expect({ where, hit: findExecutable("git", env) }).toEqual({ where, hit: file });
  }
});

posixTest("8: started in home, and in /: git and npm from the usual places are found, a program lying directly in the folder is not", () => {
  const at = tree();
  const nvm = join(at.home, ".nvm", "versions", "node", "v22.0.0", "bin");
  const npm = program(nvm, "npm");
  const git = program(at.outside, "git");
  program(at.home, "gh");
  const env = { ...lookupEnv(at, at.home, nvm, at.outside), startFolder: at.home };
  expect(findExecutable("npm", env)).toBe(npm);
  expect(findExecutable("git", env)).toBe(git);
  expect(findExecutable("gh", env)).toBeNull();

  const fromRoot = { ...env, startFolder: "/" };
  expect(findExecutable("npm", fromRoot)).toBe(npm);
  expect(findExecutable("git", fromRoot)).toBe(git);
  const path = childEnvironment(fromRoot, false, { PATH: ["/", at.outside].join(delimiter) }).PATH;
  expect(path).toBe(at.outside);

  // Above home: the folder itself stays out, the folders below it do not.
  const above = dirname(at.home);
  program(above, "claude");
  const fromAbove = { ...env, path: [above, nvm].join(delimiter), startFolder: above };
  expect(findExecutable("claude", fromAbove)).toBeNull();
  expect(findExecutable("npm", fromAbove)).toBe(npm);
});

posixTest("9: .bin above the start folder, with and without .git", () => {
  for (const git of [true, false]) {
    const at = tree();
    if (!git) rmSync(join(at.project, ".git"), { recursive: true });
    const bin = join(dirname(at.project), "node_modules", ".bin");
    program(bin, "git");
    expect({ git, hit: findExecutable("git", lookupEnv(at, bin)) }).toEqual({ git, hit: null });
  }
});

posixTest("10: global link to a file in a node_modules above starts", () => {
  const at = tree();
  const script = program(join(at.home, "node_modules", "npm", "bin"), "npm-cli.js");
  const linked = link(script, join(at.outside, "npm"));
  expect(findExecutable("npm", lookupEnv(at, at.outside))).toBe(linked);
});

macTest("11: other letter case", () => {
  const at = tree();
  program(join(at.project, "bin"), "git");
  const spelled = join(dirname(at.project), "PROJECT", "bin");
  expect(findExecutable("git", lookupEnv(at, spelled))).toBeNull();
});

posixTest("12: child's PATH is cleaned", () => {
  const at = tree();
  const file = program(at.outside, "git");
  const saved = process.env.PATH;
  process.env.PATH = [join(at.project, "bin"), "relative", at.outside].join(delimiter);
  mkdirSync(join(at.project, "bin"));
  try {
    const result = startProgram(file, [], {}, lookupEnv(at));
    expect(result.stdout.split("\n")[0]).toBe(at.outside);
  } finally {
    process.env.PATH = saved;
  }
});

test("one of our own variables replaces every spelling of its name", () => {
  const env = { ...lookupEnv(tree()), extraEnv: { npm_config_force: "false" } };
  const base = { NPM_CONFIG_FORCE: "true", Npm_Config_Force: "true", npm_config_force: "true", NPM_CONFIG_REGISTRY: "https://registry.example" };
  const got = childEnvironment(env, false, base);
  expect(Object.entries(got).filter(([key]) => key.toLowerCase() === "npm_config_force")).toEqual([["npm_config_force", "false"]]);
  // Nothing else of the person's settings is lost.
  expect(got.NPM_CONFIG_REGISTRY).toBe("https://registry.example");
});

posixTest("13: a module of ours gets the PATH as received, which keeps the user's PATH for hooks", () => {
  const at = tree();
  const env = lookupEnv(at);
  const received = [join(at.project, "bin"), at.outside].join(delimiter);
  const own = childEnvironment(env, true, { PATH: received });
  expect(own.PATH).toBe(at.outside);
  expect(own.OPUM_ORIGINAL_PATH).toBe(received);
  // An earlier one is handed on, and no other program receives it.
  const kept = { PATH: at.outside, OPUM_ORIGINAL_PATH: received };
  expect(childEnvironment(env, true, kept).OPUM_ORIGINAL_PATH).toBe(received);
  expect(childEnvironment(env, false, kept).OPUM_ORIGINAL_PATH).toBeUndefined();
  // An empty one counts as not set.
  const empty = { PATH: received, OPUM_ORIGINAL_PATH: "" };
  expect(childEnvironment(env, true, empty).OPUM_ORIGINAL_PATH).toBe(received);

  const starts: Array<[string, boolean | undefined]> = [];
  const deps = launcher({
    resolve: (name) => ({ command: `opum-${name}`, path: `/x/opum-${name}` }),
    run: (path, _args, ownModule) => {
      starts.push([path, ownModule]);
      return { status: 0, signal: null };
    },
  });
  for (const name of ["tasks", "context", "other"]) main([name], captured(), deps);
  expect(starts).toEqual([
    ["/x/opum-tasks", true],
    ["/x/opum-context", true],
    ["/x/opum-other", false],
  ]);
});

posixTest("14: the lookup reads PATH, never the kept PATH", () => {
  const at = tree();
  program(at.outside, "git");
  const savedPath = process.env.PATH;
  const savedKept = process.env.OPUM_ORIGINAL_PATH;
  process.env.PATH = "";
  process.env.OPUM_ORIGINAL_PATH = at.outside;
  try {
    const env: LookupEnv = { home: at.home, startFolder: at.project };
    expect(findExecutable("git", env)).toBeNull();
  } finally {
    process.env.PATH = savedPath;
    if (savedKept === undefined) delete process.env.OPUM_ORIGINAL_PATH;
    else process.env.OPUM_ORIGINAL_PATH = savedKept;
  }
});

posixTest("15: opum add names the plugin commands for an agent program outside the project only", () => {
  const at = tree();
  const inProject = join(at.project, "node_modules", ".bin");
  program(inProject, "claude");
  program(at.outside, "codex");
  // The start folder is the one the process began in, so this runs in its own.
  const script = `
    const { realInstallerDeps } = await import(${JSON.stringify(join(ROOT, "src", "installer", "install.ts"))});
    const deps = realInstallerDeps({ packageRoot: ".", path: process.argv[1] });
    console.log(deps.executableOnPath("claude"), deps.executableOnPath("codex"));`;
  const path = [inProject, at.outside].join(delimiter);
  const run = spawnSync(process.execPath, ["-e", script, path], { cwd: at.project, encoding: "utf8" });
  expect({ out: run.stdout, err: run.stderr }).toEqual({ out: "false true\n", err: "" });
});

posixTest("16: only in the project: message names the folder", () => {
  const at = tree();
  const bin = join(at.project, "bin");
  program(bin, "opum-tasks");
  program(bin, "opum-extra");
  const run = (name: string): string => {
    const io = captured();
    const refused = (id: string) => refusedCommand(`opum-${id}`, lookupEnv(at, bin));
    expect(main([name], io, launcher({ refused }))).toBe(1);
    return io.state.err;
  };
  expect(run("tasks")).toBe(`opum: ${moduleRefusal("tasks", bin)}\n`);
  expect(run("extra")).toBe(`opum: ${refusal("opum-extra", bin)}\n`);
  expect(run("missing")).toBe(
    "opum: no module 'missing' (looked for opum-missing on PATH); run 'opum list' to see installed modules\n",
  );

  for (const manager of ["npm", "bun"] as const) {
    const folder = join(at.project, manager);
    program(folder, manager);
    const env = { ...lookupEnv(at, folder), packageRoot: at.dir("opt", "core") };
    const text = refusal(manager, folder);
    expect(runManager(manager, ["root", "-g"], env).stderr).toBe(`opum: ${text}\n`);
    const detail = manager === "npm" ? text.slice(0, -1) : "npm is not on PATH";
    expect(detectManager(env)).toEqual({ ok: false, kind: "unreadable", detail });
  }
});

test("17: .cmd leading into the project", () => {
  const at = tree();
  const entry = join(at.project, "cli.js");
  writeFileSync(entry, "");
  mkdirSync(join(at.outside, "node_modules", "npm", "bin"), { recursive: true });
  const shim = (name: string, target: string): void =>
    writeFileSync(join(at.outside, `${name}.cmd`), `@node  "%~dp0\\${target}" %*\r\n`);
  shim("opum-tasks", relative(at.outside, entry).split("/").join("\\"));
  writeFileSync(join(at.outside, "local.js"), "");
  shim("opum-context", "local.js");
  writeFileSync(join(at.outside, "npm.cmd"), "@echo off\r\n");
  symlinkSync(entry, join(at.outside, "node_modules", "npm", "bin", "npm-cli.js"));
  const env = { ...lookupEnv(at, at.outside), platform: "win32" as const, pathExt: ".cmd" };
  expect(findExecutable("opum-tasks", env)).toBeNull();
  expect(findExecutable("npm", env)).toBeNull();
  expect(findExecutable("opum-context", env)).toBe(join(at.outside, "opum-context.cmd"));
  expect(listOpumCommandsOnPath(env).map((found) => found.command)).toEqual(["opum-context"]);
});

windowsTest("18: real .cmd start", () => {
  const at = tree();
  writeFileSync(join(at.outside, "echo.js"), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  writeFileSync(join(at.outside, "opum-x.cmd"), '@node  "%~dp0\\echo.js" %*\r\n');
  const env = lookupEnv(at, at.outside);
  const found = findExecutable("opum-x", env);
  expect(found).not.toBeNull();
  const plan = planLaunch(found as string, ["a b", "%PATH%"]);
  const result = startProgram(plan.file, plan.argv, {}, env);
  expect(JSON.parse(result.stdout)).toEqual(["a b", "%PATH%"]);
});

windowsTest("19: short name (PROGRA~1 style)", () => {
  const at = tree();
  const project = at.dir("users", "me", "work", "a project with a long name");
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, "git.cmd"), "@echo off\r\n");
  const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${project}") do @echo %~sI`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  }).stdout.trim();
  // A volume without short names cannot show this case.
  expect(short).toContain("~");
  const env = { ...lookupEnv(at, short), startFolder: project };
  expect(findExecutable("git", env)).toBeNull();
});

test("20: own package in a project install starts", () => {
  const at = tree();
  const modules = join(at.project, "node_modules");
  const script = ourPackage(modules, "tasks");
  const self = join(modules, "@opum-ai", "core");
  mkdirSync(self, { recursive: true });
  const env = { ...lookupEnv(at), selfRoot: self };
  expect(resolveLauncherCommand("tasks", env)).toEqual({ command: "opum-tasks", path: script });
  const plan = planLaunch(script, ["a b"]);
  expect(startProgram(plan.file, plan.argv, {}, env).stdout).toBe('["a b"]');

  // A global opum never does this, and only our packages count.
  const global = { ...env, selfRoot: at.dir("opt", "lib", "node_modules", "@opum-ai", "core") };
  expect(resolveLauncherCommand("tasks", global)).toBeNull();
  ourPackage(modules, "context", "someone-else");
  expect(resolveLauncherCommand("context", env)).toBeNull();
});

posixTest("21: project install layouts of npm and pnpm", () => {
  const at = tree();
  const modules = join(at.project, "node_modules");
  const store = join(modules, ".pnpm");
  const self = join(store, "@opum-ai+core@1.0.0", "node_modules", "@opum-ai", "core");
  mkdirSync(self, { recursive: true });
  const script = ourPackage(join(store, "@opum-ai+tasks@1.0.0", "node_modules"), "tasks");
  mkdirSync(join(modules, "@opum-ai"), { recursive: true });
  symlinkSync(dirname(dirname(script)), join(modules, "@opum-ai", "tasks"));
  expect(resolveLauncherCommand("tasks", { ...lookupEnv(at), selfRoot: self })?.path).toBe(script);

  // npm's flat layout, started in a folder below the project's root.
  const flat = ourPackage(modules, "context");
  const below = join(at.project, "docs");
  mkdirSync(below);
  const env = { ...lookupEnv(at), startFolder: below, selfRoot: join(modules, "@opum-ai", "core") };
  mkdirSync(env.selfRoot);
  expect(resolveLauncherCommand("context", env)?.path).toBe(flat);
});

posixTest("22: call with another cwd keeps the start folder", () => {
  const at = tree();
  const file = program(at.outside, "git");
  const saved = process.env.PATH;
  mkdirSync(join(at.project, "bin"));
  process.env.PATH = [join(at.project, "bin"), at.outside].join(delimiter);
  try {
    const env = { ...lookupEnv(at), packageRoot: at.outside };
    expect(runExecutable(file, [], env).stdout.split("\n")[0]).toBe(at.outside);
  } finally {
    process.env.PATH = saved;
  }
});

test("23: no start outside the shared code", () => {
  const source = join(__dirname, "..", "src");
  const importers = (readdirSync(source, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".ts"))
    .filter((name) => /child_process/.test(readFileSync(join(source, name), "utf8")))
    .map((name) => name.split("\\").join("/"));
  expect(importers).toEqual(["launcher/start-program.ts"]);
});

type Tree = ReturnType<typeof tree>;

/** Each way ends in `opum-x`; it returns the PATH folder and, if not the project, the start folder. */
const WAYS: Array<[string, (at: Tree) => { folder: string; startFolder?: string }]> = [
  ["a link to a .bin entry, started in home", (at) => {
    program(join(at.home, "node_modules", "x", "bin"), "cli.js");
    const entry = link("../x/bin/cli.js", join(at.home, "node_modules", ".bin", "opum-x"));
    link(entry, join(at.outside, "opum-x"));
    return { folder: at.outside, startFolder: at.home };
  }],
  ["a link to a .bin entry above the project", (at) => {
    const modules = join(dirname(at.project), "node_modules");
    program(join(modules, "x", "bin"), "cli.js");
    link(link("../x/bin/cli.js", join(modules, ".bin", "opum-x")), join(at.outside, "opum-x"));
    return { folder: at.outside };
  }],
  ["links through the project that end outside", (at) => {
    const end = program(at.dir("opt", "x"), "opum-x");
    link(link(end, join(at.project, "bin", "opum-x")), join(at.outside, "opum-x"));
    return { folder: at.outside };
  }],
  ["links through the start folder without .git", (at) => {
    const startFolder = at.dir("users", "me", "notes");
    const end = program(at.dir("opt", "x"), "opum-x");
    link(link(end, join(startFolder, "opum-x")), join(at.outside, "opum-x"));
    return { folder: at.outside, startFolder };
  }],
  ["a PATH folder through the project that ends outside", (at) => {
    program(at.dir("opt", "x"), "opum-x");
    const inner = link(at.dir("opt", "x"), join(at.project, "tools"));
    return { folder: link(inner, join(at.outside, "bin")) };
  }],
  ["a linked folder within the PATH folder", (at) => {
    program(at.dir("opt", "x", "bin"), "opum-x");
    const inner = link(at.dir("opt", "x"), join(at.project, "x"));
    return { folder: join(link(inner, join(at.outside, "x")), "bin") };
  }],
  ["a linked folder within a link's target", (at) => {
    program(at.dir("opt", "x", "bin"), "opum-x");
    const inner = link(at.dir("opt", "x"), join(at.project, "x"));
    link(join(inner, "bin", "opum-x"), join(at.outside, "opum-x"));
    return { folder: at.outside };
  }],
  ["a program directly in home, started there", (at) => {
    program(at.home, "opum-x");
    return { folder: at.home, startFolder: at.home };
  }],
  ["a link that lies directly in home, started there", (at) => {
    const end = program(at.dir("opt", "x"), "opum-x");
    link(link(end, join(at.home, "opum-x")), join(at.outside, "opum-x"));
    return { folder: at.outside, startFolder: at.home };
  }],
];

for (const [label, build] of WAYS)
  posixTest(`24: every step counts: ${label}`, () => {
    const at = tree();
    const { folder, startFolder = at.project } = build(at);
    const env = { ...lookupEnv(at, folder), startFolder };
    expect(findExecutable("opum-x", env)).toBeNull();
    expect(refusedCommand("opum-x", env)).toBe(refusal("opum-x", folder));
    expect(listOpumCommandsOnPath(env)).toEqual([]);

    // A refused hit doesn't end the search.
    const path = program(at.dir("later"), "opum-x");
    const more = { ...env, path: [folder, at.dir("later")].join(delimiter) };
    expect(findExecutable("opum-x", more)).toBe(path);
    expect(refusedCommand("opum-x", more)).toBeNull();
    expect(listOpumCommandsOnPath(more)).toEqual([{ command: "opum-x", path }]);
  });

/** Lines of a command file outside that lead to a file of the project. */
const COMMAND_FILES: Array<[string, (toProject: string, project: string) => string]> = [
  ["another command file, by %~dp0", (to) => `@"%~dp0${to}\\node_modules\\.bin\\x.cmd" %*`],
  ["another command file, by %dp0%", (to) => `@CALL "%dp0%\\${to}\\node_modules\\.bin\\x.cmd" %*`],
  ["a name without its extension", (to) => `@call "%~dp0${to}\\node_modules\\.bin\\x" %*`],
  ["a line without %*", (to) => `@"%~dp0${to}\\node_modules\\.bin\\x.cmd" %1 %2`],
  ["a variable that is set first", (to) => `SET "CLI=%~dp0${to}\\cli.js"\r\nnode "%CLI%" %*`],
  ["an absolute Node entry", (_to, project) => `@node "${project}/cli.js" %*`],
  ["an absolute Node entry without quotes", (_to, project) => `@node ${project}/cli.js %*`],
  ["a name relative to the current folder", () => "@node cli.js %*"],
  ["a path relative to the current folder", () => "@node_modules\\.bin\\x.cmd %*"],
  ["a path below %CD%", () => '@"%CD%\\node_modules\\.bin\\x.cmd" %*'],
  ["a second command file outside", () => '@"%~dp0next\\step.cmd" %*'],
];

for (const [label, line] of COMMAND_FILES)
  test(`25: every step of a command file counts: ${label}`, () => {
    const at = tree();
    mkdirSync(join(at.project, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(at.project, "node_modules", ".bin", "x.cmd"), "@echo off\r\n");
    writeFileSync(join(at.project, "cli.js"), "");
    const toProject = relative(at.outside, at.project).split(/[\\/]/).join("\\");
    writeFileSync(join(at.dir("tools", "next"), "step.cmd"), `@node "%~dp0..\\${toProject}\\cli.js" %*\r\n`);
    writeFileSync(join(at.outside, "opum-x.cmd"), `${line(toProject, at.project)}\r\n`);
    const env = { ...lookupEnv(at, at.outside), platform: "win32" as const, pathExt: ".cmd" };
    expect(findExecutable("opum-x", env)).toBeNull();
    expect(refusedCommand("opum-x", env)).toBe(refusal("opum-x", at.outside));
    expect(listOpumCommandsOnPath(env)).toEqual([]);

    const later = at.dir("later");
    writeFileSync(join(later, "cli.js"), "");
    writeFileSync(join(later, "opum-x.cmd"), '@node  "%~dp0\\cli.js" %*\r\n');
    const more = { ...env, path: [at.outside, later].join(delimiter) };
    expect(findExecutable("opum-x", more)).toBe(join(later, "opum-x.cmd"));
    expect(listOpumCommandsOnPath(more).map((found) => found.path)).toEqual([join(later, "opum-x.cmd")]);

    // Started elsewhere, the same command file is found.
    const elsewhere = { ...env, startFolder: at.dir("users", "me", "notes") };
    expect(findExecutable("opum-x", elsewhere)).toBe(join(at.outside, "opum-x.cmd"));
  });

test("26: command files behind one another are followed 40 steps, and one may name itself", () => {
  const at = tree();
  const env = { ...lookupEnv(at, at.outside), platform: "win32" as const, pathExt: ".cmd" };
  const chain = (name: string, files: number): void => {
    for (let index = 0; index < files; index++) {
      const own = index === 0 ? name : `${name}-${index}`;
      const next = index === files - 1 ? "%~dp0cli.js" : `%~dp0${name}-${index + 1}.cmd`;
      writeFileSync(join(at.outside, `${own}.cmd`), `@"${next}" %*\r\n`);
    }
  };
  writeFileSync(join(at.outside, "cli.js"), "");
  chain("short", 39);
  chain("long", 40);
  writeFileSync(join(at.outside, "self.cmd"), '@"%~dp0self.cmd" %*\r\n');
  expect(findExecutable("short", env)).not.toBeNull();
  expect(findExecutable("long", env)).toBeNull();
  expect(findExecutable("self", env)).not.toBeNull();
});

test("27: the start folder no longer exists", () => {
  const at = tree();
  const env = { ...lookupEnv(at, at.outside), startFolder: join(at.base, "gone") };
  expect(startFolderGone(env)).toBe(true);
  expect(startFolderGone(lookupEnv(at))).toBe(false);
  program(at.outside, "opum-x");
  expect(findExecutable("opum-x", env)).toBeNull();
  expect(listOpumCommandsOnPath(env)).toEqual([]);
  for (const command of [[], ["tasks"], ["list"], ["add", "tasks"], ["update"]]) {
    const io = captured();
    expect(main(command, io, launcher({ folderGone: () => true }))).toBe(1);
    expect(io.state).toEqual({
      out: "",
      err: "opum: The current folder no longer exists. Change to another folder and try again.\n",
    });
  }
  expect(main(["--version"], captured(), launcher({ folderGone: () => true }))).toBe(0);
});

/** What a layout provides: PATH, and where git, npm and our module are found. */
interface Layout {
  readonly path: string[];
  readonly git: string;
  readonly npm: string;
  readonly tasks: string;
  readonly startFolder?: string;
  readonly selfRoot?: string;
}

/** The usual folders: git and npm outside the project. */
function usual(at: Tree) {
  const git = program(at.dir("usr", "bin"), "git");
  const cli = program(at.dir("usr", "lib", "node_modules", "npm", "bin"), "npm-cli.js");
  return { path: [at.dir("usr", "bin")], git, npm: link(cli, join(at.dir("usr", "bin"), "npm")) };
}

/** Our module as a global package below `prefix`, with its link in `bin`. */
function globalModule(prefix: string): string {
  const script = ourPackage(join(prefix, "lib", "node_modules"), "tasks");
  chmodSync(script, 0o755);
  return link(relative(join(prefix, "bin"), script), join(prefix, "bin", "opum-tasks"));
}

/** Core and Tasks installed in the project, with the `.bin` entries of its folders on PATH. */
function inProject(at: Tree) {
  const modules = join(at.project, "node_modules");
  const tasks = ourPackage(modules, "tasks");
  const selfRoot = join(modules, "@opum-ai", "core");
  mkdirSync(selfRoot);
  for (const name of ["npm", "git", "opum-tasks"]) program(join(modules, ".bin"), name);
  const bins = [at.project, dirname(at.project), at.home].map((folder) =>
    join(folder, "node_modules", ".bin"),
  );
  return { tasks, selfRoot, bins };
}

const LAYOUTS: Array<[string, (at: Tree) => Layout]> = [
  ["npm global", (at) => ({ ...usual(at), tasks: globalModule(at.dir("usr")) })],
  ["npx, installed in the project", (at) => {
    const { bins, ...own } = inProject(at);
    const more = usual(at);
    return { ...more, ...own, path: [...bins, at.dir("usr", "lib", "node-gyp-bin"), ...more.path] };
  }],
  ["npx, not installed", (at) => {
    const modules = at.dir("users", "me", ".npm", "_npx", "0a1b", "node_modules");
    const script = ourPackage(modules, "tasks");
    chmodSync(script, 0o755);
    const tasks = link("../@opum-ai/tasks/bin/start.cjs", join(modules, ".bin", "opum-tasks"));
    const more = usual(at);
    const selfRoot = join(modules, "@opum-ai", "core");
    mkdirSync(selfRoot);
    return { ...more, path: [join(modules, ".bin"), ...more.path], tasks, selfRoot };
  }],
  ["npm run, in a folder below the project's root", (at) => {
    const { bins, ...own } = inProject(at);
    const more = usual(at);
    const startFolder = join(at.project, "packages", "one");
    mkdirSync(startFolder, { recursive: true });
    return { ...more, ...own, startFolder, path: [...bins, ...more.path] };
  }],
  ["pnpm", (at) => {
    const modules = join(at.project, "node_modules");
    const store = (id: string) => join(modules, ".pnpm", `@opum-ai+${id}@1.0.0`, "node_modules");
    const tasks = ourPackage(store("tasks"), "tasks");
    link(dirname(dirname(tasks)), join(modules, "@opum-ai", "tasks"));
    const selfRoot = join(store("core"), "@opum-ai", "core");
    mkdirSync(selfRoot, { recursive: true });
    program(join(modules, ".bin"), "opum-tasks");
    const more = usual(at);
    return { ...more, path: [join(modules, ".bin"), ...more.path], tasks, selfRoot };
  }],
  ["Yarn 1, with its folder of node and yarn", (at) => {
    const { bins, ...own } = inProject(at);
    const more = usual(at);
    const wrappers = at.dir("tmp", "yarn--1-0.5");
    for (const name of ["node", "yarn"]) program(wrappers, name);
    return { ...more, ...own, path: [wrappers, ...bins, ...more.path] };
  }],
  ["Yarn Berry, with its folder of wrappers", (at) => {
    const wrappers = at.dir("tmp", "xfs-0a1b");
    const more = usual(at);
    const tasks = program(wrappers, "opum-tasks");
    return { ...more, path: [wrappers, ...more.path], tasks };
  }],
  ["nvm, started in home", (at) => {
    const prefix = at.dir("users", "me", ".nvm", "versions", "node", "v22.0.0");
    const cli = program(join(prefix, "lib", "node_modules", "npm", "bin"), "npm-cli.js");
    const npm = link(relative(join(prefix, "bin"), cli), join(prefix, "bin", "npm"));
    const more = usual(at);
    const tasks = globalModule(prefix);
    return { ...more, path: [join(prefix, "bin"), ...more.path], npm, tasks, startFolder: at.home };
  }],
  ["Volta, started in home", (at) => {
    const bin = at.dir("users", "me", ".volta", "bin");
    program(bin, "volta-shim");
    const npm = link("volta-shim", join(bin, "npm"));
    const tasks = link("volta-shim", join(bin, "opum-tasks"));
    const more = usual(at);
    return { ...more, path: [bin, ...more.path], npm, tasks, startFolder: at.home };
  }],
  ["bun in home, started there", (at) => {
    const install = at.dir("users", "me", ".bun");
    const script = ourPackage(join(install, "install", "global", "node_modules"), "tasks");
    chmodSync(script, 0o755);
    const tasks = link(relative(join(install, "bin"), script), join(install, "bin", "opum-tasks"));
    const more = usual(at);
    return { ...more, path: [join(install, "bin"), ...more.path], tasks, startFolder: at.home };
  }],
  ["Homebrew", (at) => {
    const brew = at.dir("opt", "homebrew");
    program(join(brew, "Cellar", "git", "2.50.0", "bin"), "git");
    program(join(brew, "lib", "node_modules", "npm", "bin"), "npm-cli.js");
    const git = link("../Cellar/git/2.50.0/bin/git", join(brew, "bin", "git"));
    const npm = link("../lib/node_modules/npm/bin/npm-cli.js", join(brew, "bin", "npm"));
    return { path: [join(brew, "bin")], git, npm, tasks: globalModule(brew) };
  }],
  ["started in /, as in a container", (at) => ({
    ...usual(at),
    tasks: globalModule(at.dir("usr")),
    startFolder: "/",
  })],
];

for (const [label, build] of LAYOUTS)
  posixTest(`28: normal installation: ${label}`, () => {
    const at = tree();
    const { path, git, npm, tasks, ...rest } = build(at);
    const env = { ...lookupEnv(at, ...path), ...rest };
    expect({
      git: findExecutable("git", env),
      npm: findExecutable("npm", env),
      tasks: resolveLauncherCommand("tasks", env)?.path,
    }).toEqual({ git, npm, tasks });
  });

const ROOT = join(__dirname, "..");

/** The real package, built into `folder`. */
function builtCore(folder: string): string {
  const built = spawnSync(
    "node",
    [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json", "--outDir", join(folder, "dist")],
    { cwd: ROOT, encoding: "utf8" },
  );
  expect({ status: built.status, out: built.stdout }).toEqual({ status: 0, out: "" });
  mkdirSync(join(folder, "bin"));
  copyFileSync(join(ROOT, "bin", "opum.cjs"), join(folder, "bin", "opum.cjs"));
  copyFileSync(join(ROOT, "package.json"), join(folder, "package.json"));
  return join(folder, "bin", "opum.cjs");
}

posixTest("29: the real opum under Node", () => {
  const at = tree();
  const opum = builtCore(at.dir("opt", "core"));
  const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
  const run = (cwd: string, path: string[], args: string[], before: string[] = []) => {
    const env = { HOME: at.home, PATH: path.join(delimiter) };
    const { status, stdout, stderr } = spawnSync(node, [...before, opum, ...args], { cwd, env, encoding: "utf8" });
    return { status, stdout, stderr };
  };
  const later = at.dir("later");
  program(later, "opum-x");
  const good = { status: 0, stdout: `${later}\nunset\na b\n`, stderr: "" };

  // A link to a .bin entry of home, started in home.
  program(join(at.home, "node_modules", "x", "bin"), "cli.js");
  link(link("../x/bin/cli.js", join(at.home, "node_modules", ".bin", "opum-x")), join(at.outside, "opum-x"));
  // A PATH folder that is a link of the project and ends outside.
  program(at.dir("opt", "x"), "opum-x");
  const through = link(at.dir("opt", "x"), join(at.project, "tools"));
  const refused = (folder: string) => ({ status: 1, stdout: "", stderr: `opum: ${refusal("opum-x", folder)}\n` });
  expect(run(at.home, [at.outside], ["x"])).toEqual(refused(at.outside));
  expect(run(at.project, [through], ["x"])).toEqual(refused(through));
  // The folder itself is allowed, so the child's PATH keeps it.
  const both = [at.outside, later].join(delimiter);
  expect(run(at.home, [at.outside, later], ["x", "a b"])).toEqual({ ...good, stdout: `${both}\nunset\na b\n` });
  expect(run(at.project, [through, later], ["x", "a b"])).toEqual(good);

  // A program below home starts from home, one directly in home doesn't.
  const bin = join(at.home, "bin");
  program(bin, "opum-tasks");
  program(at.home, "opum-context");
  const path = [at.home, bin].join(delimiter);
  expect(run(at.home, [at.home, bin], ["tasks"])).toEqual({ status: 0, stdout: `${bin}\n${path}\n`, stderr: "" });
  expect(run(at.home, [at.home, bin], ["context"]).stderr).toBe(`opum: ${moduleRefusal("context", at.home)}\n`);

  // A user without a home folder.
  const noHome = join(at.base, "no-home.cjs");
  writeFileSync(noHome, 'require("node:os").homedir = () => { throw new Error("no home"); };\n');
  expect(run(at.project, [later], ["x", "a b"], ["--require", noHome])).toEqual(good);

  // The start folder is removed while the shell is in it.
  const gone = join(at.project, "gone");
  const inGone = (command: string) => {
    mkdirSync(gone);
    const script = 'cd "$1" && rmdir "$1" && exec "$2" "$3" "$4"';
    const env = { HOME: at.home, PATH: ["/usr/bin", "/bin", later].join(delimiter) };
    return spawnSync("/bin/sh", ["-c", script, "sh", gone, node, opum, command], { env, encoding: "utf8" });
  };
  const stopped = inGone("x");
  expect({ status: stopped.status, stdout: stopped.stdout, stderr: stopped.stderr }).toEqual({
    status: 1,
    stdout: "",
    stderr: "opum: The current folder no longer exists. Change to another folder and try again.\n",
  });
  expect(inGone("--version").status).toBe(0);
}, 120_000);

const realInstalls = process.env.OPUM_REAL_INSTALLS === "1" && !windows;
if (!realInstalls) console.log("30: the real pnpm installation is skipped; OPUM_REAL_INSTALLS=1 runs it");

test.skipIf(!realInstalls)("30: a real pnpm project installation starts our other package", () => {
  const at = tree();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: at.home,
    npm_config_userconfig: "/dev/null",
    npm_config_cache: at.dir("npm-cache"),
    npm_config_store_dir: at.dir("pnpm-store"),
  };
  const run = (cwd: string, command: string, ...args: string[]) => {
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
    expect({ args, status: result.status, stderr: result.status === 0 ? "" : result.stderr + result.stdout })
      .toEqual({ args, status: 0, stderr: "" });
    return result.stdout;
  };
  const core = at.dir("core");
  builtCore(core);
  const packages = at.dir("packages");
  const tasks = dirname(dirname(ourPackage(packages, "tasks")));
  writeFileSync(
    join(tasks, "package.json"),
    JSON.stringify({ name: "@opum-ai/tasks", version: "1.0.0", bin: { "opum-tasks": "bin/start.cjs" } }),
  );
  const packed = at.dir("packed");
  for (const folder of [core, tasks])
    run(folder, "npm", "pack", "--ignore-scripts", "--pack-destination", packed);
  const files = readdirSync(packed);
  const file = (id: string) => `file:${join(packed, files.find((name) => name.includes(id)) ?? id)}`;
  writeFileSync(
    join(at.project, "package.json"),
    JSON.stringify({
      name: "made-up-project",
      private: true,
      dependencies: { "@opum-ai/core": file("core"), "@opum-ai/tasks": file("tasks") },
    }),
  );
  run(at.project, "npx", "--yes", "pnpm@10", "install");
  expect(readdirSync(join(at.project, "node_modules"))).toContain(".pnpm");
  expect(run(at.project, "npx", "--yes", "pnpm@10", "exec", "opum", "tasks", "a b")).toBe('["a b"]');
  expect(run(at.project, join(at.project, "node_modules", ".bin", "opum"), "tasks", "a b")).toBe('["a b"]');
}, 300_000);
