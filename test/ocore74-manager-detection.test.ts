import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { main, type LauncherDeps } from "../src/cli.js";
import { exitCodes } from "../src/contract/exit-codes.js";
import {
  addModule,
  listInstalled,
  realInstallerDeps,
  updateAll,
  type InstallerDeps,
} from "../src/installer/install.js";
import { findExecutable, listOpumCommandsOnPath } from "../src/launcher/presence.js";
import {
  detectManager,
  globalRoot,
  matchesGlobalInstall,
  type ManagerDetection,
  type ManagerEnv,
  type ManagerRunResult,
  type PackageManager,
} from "../src/installer/package-manager.js";

/**
 * OCORE-74 (part 2): `opum add` and `opum update` work only when Core is a
 * global npm or bun install; every other manager (pnpm, yarn) and every other
 * layout (local, npx) stops cleanly with exit 6 and one plain-English text, and
 * `opum list` refuses instead of saying "not installed".
 */

setDefaultTimeout(30_000);
const REAL_TMPDIR = realpathSync(tmpdir());
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "ocore74-"): string {
  const dir = mkdtempSync(join(REAL_TMPDIR, prefix));
  made.push(dir);
  return dir;
}

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function npmShim(target: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%~dp0${target}" %*`,
    "",
  ].join("\r\n");
}

/** Write a Node program as an executable command on this OS (`npm` or `npm.cmd` on Windows). */
function writeNodeCommand(dir: string, name: string, script: string): void {
  const jsPath = join(dir, `${name}-stub.js`);
  writeFileSync(jsPath, script);
  if (process.platform === "win32") {
    writeFileSync(join(dir, `${name}.cmd`), npmShim(`${name}-stub.js`));
  } else {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(jsPath)} "$@"\n`,
    );
    chmodSync(path, 0o755);
  }
}

interface NpmStub {
  readonly prefix?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}

function writeNpmStub(dir: string, stub: NpmStub = {}): void {
  const lines = ['"use strict";', "const args = process.argv.slice(2);"];
  lines.push('if (args[0] === "root" && args[1] === "-g") {');
  if (stub.stderr !== undefined)
    lines.push(`  process.stderr.write(${JSON.stringify(stub.stderr)});`);
  if (stub.stdout !== undefined)
    lines.push(`  process.stdout.write(${JSON.stringify(stub.stdout)});`);
  else if (stub.prefix !== undefined)
    lines.push(`  process.stdout.write(${JSON.stringify(stub.prefix)} + "\\n");`);
  lines.push(`  process.exit(${stub.code ?? 0});`);
  lines.push("}");
  lines.push("process.exit(1);");
  writeNodeCommand(dir, "npm", lines.join("\n"));
}

function writeBunStub(dir: string, binDir: string): void {
  const script = [
    '"use strict";',
    "const args = process.argv.slice(2);",
    'if (args[0] === "pm" && args[1] === "bin" && args[2] === "-g") {',
    `  process.stdout.write(${JSON.stringify(binDir)} + "\\n");`,
    "  process.exit(0);",
    "}",
    "process.exit(1);",
  ].join("\n");
  writeNodeCommand(dir, "bun", script);
}

function managerEnv(
  packageRoot: string,
  commandsDir: string | null,
  platform: NodeJS.Platform = process.platform,
): ManagerEnv {
  return {
    packageRoot,
    path: commandsDir === null ? "" : commandsDir,
    pathExt: ".COM;.EXE;.BAT;.CMD",
    platform,
    // Never the machine's own bun settings.
    bunInstallGlobalDir: "",
    bunInstall: "",
    home: join(REAL_TMPDIR, "ocore74-no-home"),
  };
}

// ---------------------------------------------------------------------------
// Detection fixtures on disk
// ---------------------------------------------------------------------------

test("custom prefix, nvm, fnm and Homebrew-shaped npm prefixes match through npm root -g", () => {
  const base = tempDir("ocore74-prefixes-");
  const commands = tempDir("ocore74-cmd-");
  const layouts: Array<[string, string]> = [
    ["custom prefix", join(base, "custom", "lib", "node_modules")],
    ["nvm", join(base, ".nvm", "versions", "node", "v22.0.0", "lib", "node_modules")],
    [
      "fnm",
      join(base, ".local", "share", "fnm", "node-versions", "v22.19.0", "installation", "lib", "node_modules"),
    ],
    ["Homebrew", join(base, "homebrew", "Cellar", "node", "22.0.0", "lib", "node_modules")],
  ];
  for (const [label, globalRoot] of layouts) {
    const packageRoot = makeDir(join(globalRoot, "@opum-ai", "core"));
    const cmd = join(commands, label.replace(/\W+/g, "-"));
    makeDir(cmd);
    writeNpmStub(cmd, { prefix: globalRoot });
    expect({ label, result: detectManager(managerEnv(packageRoot, cmd)) }).toEqual({
      label,
      result: { ok: true, manager: "npm" },
    });
  }
});

test("an npm prefix through a symbolic link or junction matches by real path", () => {
  const base = tempDir("ocore74-symlink-");
  const commands = tempDir("ocore74-cmd-");
  const realPrefix = makeDir(join(base, "real-prefix"));
  const linkPrefix = join(base, "link-prefix");
  symlinkSync(realPrefix, linkPrefix, process.platform === "win32" ? "junction" : "dir");
  const packageRoot = makeDir(
    join(realPrefix, "lib", "node_modules", "@opum-ai", "core"),
  );
  writeNpmStub(commands, { prefix: join(linkPrefix, "lib", "node_modules") });
  expect(detectManager(managerEnv(packageRoot, commands))).toEqual({
    ok: true,
    manager: "npm",
  });
});

test("a bun global install matches through bun pm bin -g", () => {
  const base = tempDir("ocore74-bun-");
  const commands = tempDir("ocore74-cmd-");
  const bunInstall = join(base, "bun");
  const packageRoot = makeDir(
    join(bunInstall, "install", "global", "node_modules", "@opum-ai", "core"),
  );
  writeBunStub(commands, join(bunInstall, "bin"));
  expect(detectManager(managerEnv(packageRoot, commands))).toEqual({
    ok: true,
    manager: "bun",
  });
});

test("bun's own global folders are recognised when the bin folder is elsewhere", () => {
  const base = tempDir("ocore74-bun-dirs-");
  const commands = tempDir("ocore74-cmd-");
  // As with BUN_INSTALL_BIN: the bin folder says nothing about the packages.
  writeBunStub(commands, join(base, "moved-bin", "bin"));
  const globalDir = join(base, "global-dir");
  const install = join(base, "bun-install");
  const home = join(base, "home");
  const cases: Array<[string, string, Partial<ManagerEnv>]> = [
    ["BUN_INSTALL_GLOBAL_DIR", join(globalDir, "node_modules"), { bunInstallGlobalDir: globalDir }],
    ["BUN_INSTALL", join(install, "install", "global", "node_modules"), { bunInstall: install }],
    ["home", join(home, ".bun", "install", "global", "node_modules"), { home }],
  ];
  for (const [label, root, settings] of cases) {
    const packageRoot = makeDir(join(root, "@opum-ai", "core"));
    const env = { ...managerEnv(packageRoot, commands), ...settings };
    expect({ label, result: detectManager(env) }).toEqual({
      label,
      result: { ok: true, manager: "bun" },
    });
    expect({ label, root: globalRoot("bun", env) }).toEqual({ label, root });
  }
});

test("bun's folder derived from bun pm bin -g is the last candidate", () => {
  const base = tempDir("ocore74-bun-derived-");
  const commands = tempDir("ocore74-cmd-");
  writeBunStub(commands, join(base, "bun", "bin"));
  const root = join(base, "bun", "install", "global", "node_modules");
  const packageRoot = makeDir(join(root, "@opum-ai", "core"));
  const env = {
    ...managerEnv(packageRoot, commands),
    bunInstallGlobalDir: join(base, "other-global"),
    bunInstall: join(base, "other-install"),
  };
  expect(detectManager(env)).toEqual({ ok: true, manager: "bun" });
  expect(globalRoot("bun", env)).toBe(root);
});

test("a Volta install is refused as volta and names volta install with the pair version", () => {
  const base = tempDir("ocore74-volta-");
  const image = join(base, ".volta", "tools", "image", "packages", "@opum-ai", "core");
  for (const layout of [
    join(image, "lib", "node_modules", "@opum-ai", "core"),
    join(image, "node_modules", "@opum-ai", "core"),
  ]) {
    const packageRoot = makeDir(layout);
    expect(detectManager(managerEnv(packageRoot, null))).toEqual({
      ok: false,
      kind: "volta",
      detail: realpathSync(packageRoot),
    });
  }

  const volta: ManagerDetection = { ok: false, kind: "volta", detail: image };
  const addIo = memoryIo();
  const deps = refusalDeps(volta, "1.4.0");
  expect(addModule("context", addIo, deps)).toBe(6);
  expect(addIo.state.err).toContain("this opum was installed with volta");
  expect(addIo.state.err).toContain("volta install @opum-ai/context@1.4.0");
  expect(addIo.state.err).toContain("Nothing was changed.");
  expect(deps.runs).toEqual([]);

  const updateIo = memoryIo();
  expect(updateAll(updateIo, refusalDeps(volta))).toBe(6);
  expect(updateIo.state.err).toContain(
    "Use volta install to install @opum-ai/context and @opum-ai/tasks both at the same new version",
  );
});

test("on Windows the .cmd is the command, not the shell script or .ps1 npm writes beside it", () => {
  const dir = tempDir("ocore74-windows-folder-");
  for (const name of ["npm", "opum-tasks"]) {
    for (const file of [name, `${name}.cmd`, `${name}.ps1`]) {
      writeFileSync(join(dir, file), "stub\n");
      chmodSync(join(dir, file), 0o755);
    }
  }
  // Lower case so the lookup also meets these files on a case-sensitive host.
  const env = { path: dir, platform: "win32" as const, pathExt: ".com;.exe;.bat;.cmd" };
  for (const name of ["npm", "opum-tasks"]) {
    expect(findExecutable(name, env)).toBe(join(dir, `${name}.cmd`));
    expect(findExecutable(`${name}.cmd`, env)).toBe(join(dir, `${name}.cmd`));
    expect(findExecutable(`${name}.ps1`, env)).toBeNull();
  }
  expect(listOpumCommandsOnPath(env)).toEqual([
    { command: "opum-tasks", path: join(dir, "opum-tasks.cmd") },
  ]);
});

test("pnpm 10's .pnpm layout and pnpm 12's store/v11/links layout are refused as pnpm", () => {
  const base = tempDir("ocore74-pnpm-");
  const commands = tempDir("ocore74-cmd-");
  const pnpm10Root = makeDir(
    join(
      base,
      "pnpm-home",
      "global",
      "5",
      ".pnpm",
      "@opum-ai+core@1.0.0",
      "node_modules",
      "@opum-ai",
      "core",
    ),
  );
  // npm missing does not matter: the layout classifies before npm readability.
  expect(detectManager(managerEnv(pnpm10Root, null))).toEqual({
    ok: false,
    kind: "pnpm",
    detail: realpathSync(pnpm10Root),
  });

  const pnpm12Root = makeDir(
    join(
      base,
      "pnpm-store",
      "store",
      "v11",
      "links",
      "@opum-ai",
      "core",
      "1.0.0",
      "abcdef123456",
      "node_modules",
      "@opum-ai",
      "core",
    ),
  );
  writeNpmStub(commands, { prefix: join(base, "elsewhere", "node_modules") });
  expect(detectManager(managerEnv(pnpm12Root, commands))).toEqual({
    ok: false,
    kind: "pnpm",
    detail: realpathSync(pnpm12Root),
  });
});

test("yarn 1 POSIX and Windows layouts are refused as yarn", () => {
  const base = tempDir("ocore74-yarn-");
  for (const layout of [
    join(base, "data", "yarn", "global", "node_modules", "@opum-ai", "core"),
    join(base, "Yarn", "Data", "global", "node_modules", "@opum-ai", "core"),
  ]) {
    const packageRoot = makeDir(layout);
    expect(detectManager(managerEnv(packageRoot, null))).toEqual({
      ok: false,
      kind: "yarn",
      detail: realpathSync(packageRoot),
    });
  }
});

test("npx and local node_modules layouts are refused as other and name the package folder", () => {
  const base = tempDir("ocore74-other-");
  const commands = tempDir("ocore74-cmd-");
  writeNpmStub(commands, { prefix: join(base, "global-prefix", "lib", "node_modules") });
  for (const layout of [
    join(base, "npm", "_npx", "deadbeef", "node_modules", "@opum-ai", "core"),
    join(base, "project", "node_modules", "@opum-ai", "core"),
  ]) {
    const packageRoot = makeDir(layout);
    expect(detectManager(managerEnv(packageRoot, commands))).toEqual({
      ok: false,
      kind: "other",
      detail: realpathSync(packageRoot),
      npmRoot: join(base, "global-prefix", "lib", "node_modules"),
    });
  }
});

test("npm missing, failing or printing nothing is unreadable with the reason", () => {
  const base = tempDir("ocore74-unreadable-");
  const packageRoot = makeDir(
    join(base, "plain", "node_modules", "@opum-ai", "core"),
  );
  const emptyCommands = tempDir("ocore74-empty-");
  expect(detectManager(managerEnv(packageRoot, emptyCommands))).toEqual({
    ok: false,
    kind: "unreadable",
    detail: "npm is not on PATH",
  });

  const failingCommands = tempDir("ocore74-fail-");
  writeNpmStub(failingCommands, {
    code: 1,
    stderr: "npm ERR! code EACCES\nnpm ERR! second line\n",
  });
  const failing = detectManager(managerEnv(packageRoot, failingCommands));
  expect(failing.ok).toBe(false);
  if (!failing.ok) {
    expect(failing.kind).toBe("unreadable");
    expect(failing.detail).toContain("exited 1");
    expect(failing.detail).toContain("npm ERR! code EACCES");
    expect(failing.detail).not.toContain("second line");
  }

  const silentCommands = tempDir("ocore74-silent-");
  writeNpmStub(silentCommands, { stdout: "\n  \n", code: 0 });
  expect(detectManager(managerEnv(packageRoot, silentCommands))).toEqual({
    ok: false,
    kind: "unreadable",
    detail: "npm root -g printed nothing",
  });
});

test("win32 comparison ignores case while a case-sensitive platform keeps the difference", () => {
  // Nearest-existing-parent resolution keeps the case of nonexistent tails on
  // every host, so both directions are deterministic under the injected platform.
  const base = tempDir("ocore74-case-");
  const globalRoot = join(base, "GLOBAL-CASE");
  const packageRoot = join(base, "global-case", "node_modules", "@opum-ai", "core");
  expect(matchesGlobalInstall(globalRoot, packageRoot, "win32")).toBe(true);
  expect(matchesGlobalInstall(globalRoot, packageRoot, "linux")).toBe(false);
  expect(matchesGlobalInstall(globalRoot, packageRoot, "darwin")).toBe(false);
  expect(
    matchesGlobalInstall("C:\\Global", "c:\\global\\node_modules\\@opum-ai\\core", "win32"),
  ).toBe(true);
  expect(
    matchesGlobalInstall("C:\\Global", "c:\\global\\node_modules\\@opum-ai\\core", "linux"),
  ).toBe(false);
  expect(
    matchesGlobalInstall(globalRoot, join(globalRoot, "@opum-ai", "core"), "linux"),
  ).toBe(true);
  expect(
    matchesGlobalInstall(globalRoot, join(globalRoot, "@opum-ai", "core", "dist"), "linux"),
  ).toBe(true);

  // On disk, with platform injected as win32: npm root -g reports the prefix
  // in one letter case and Core's package root sits under the other.
  const commands = tempDir("ocore74-case-cmd-");
  const diskPackageRoot = makeDir(
    join(base, "CasePrefix", "lib", "node_modules", "@opum-ai", "core"),
  );
  writeNpmStub(commands, {
    prefix: join(base, "caseprefix", "lib", "node_modules"),
  });
  let diskEnv = managerEnv(diskPackageRoot, commands, "win32");
  if (process.platform !== "win32") {
    // Windows lookup needs an extension; this one is run directly on POSIX.
    renameSync(join(commands, "npm"), join(commands, "npm.sh"));
    diskEnv = { ...diskEnv, pathExt: ".sh" };
  }
  expect(detectManager(diskEnv)).toEqual({ ok: true, manager: "npm" });
});

// ---------------------------------------------------------------------------
// Refusal texts
// ---------------------------------------------------------------------------

function memoryIo() {
  const state = { out: "", err: "" };
  return {
    state,
    stdout: { write: (chunk: string) => void (state.out += chunk) },
    stderr: { write: (chunk: string) => void (state.err += chunk) },
  };
}

function refusalDeps(
  detection: ManagerDetection,
  partnerVersion: string | null = null,
): InstallerDeps & {
  runs: { manager: PackageManager; args: readonly string[] }[];
  versionCalls: string[];
  installedCalls: string[];
  commandVersionCalls: string[];
} {
  const runs: { manager: PackageManager; args: readonly string[] }[] = [];
  const versionCalls: string[] = [];
  const installedCalls: string[] = [];
  const commandVersionCalls: string[] = [];
  return {
    runs,
    versionCalls,
    installedCalls,
    commandVersionCalls,
    detect: () => detection,
    globalRoot: () => "/fake/global",
    run: (manager: PackageManager, args: readonly string[]): ManagerRunResult => {
      runs.push({ manager, args });
      return { status: 0, stdout: "", stderr: "" };
    },
    versionInfo: (_manager: PackageManager, pkg: string) => {
      versionCalls.push(pkg);
      return null;
    },
    installedVersion: (_manager: PackageManager, pkg: string) => {
      installedCalls.push(pkg);
      return null;
    },
    listOnPath: () => [],
    detectPresence: () => null,
    commandVersion: (command: string) => {
      commandVersionCalls.push(command);
      return partnerVersion;
    },
    executableOnPath: () => false,
  };
}

const PNPM: ManagerDetection = {
  ok: false,
  kind: "pnpm",
  detail: "/fake/.pnpm/@opum-ai+core@1.0.0/node_modules/@opum-ai/core",
};

function writePartnerCommand(dir: string, name: string, stdout: string, recordPath: string): void {
  const script = [
    '"use strict";',
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    "process.exit(0);",
  ].join("\n");
  writeNodeCommand(dir, name, script);
}

test("pnpm and yarn refusals name the tool, the npm/bun limit, the pair version and the full command", () => {
  // Known partner version: adding context reads opum-tasks --version once and
  // prints the exact pair-locked command.
  const partnerDir = tempDir("ocore74-partner-");
  const record = join(partnerDir, "opum-tasks.record");
  writePartnerCommand(partnerDir, "opum-tasks", "1.4.0\n", record);
  const packageRoot = tempDir("ocore74-root-");
  const real = realInstallerDeps({
    packageRoot,
    path: partnerDir,
    platform: process.platform,
  });
  const known = refusalDeps(PNPM);
  known.commandVersion = real.commandVersion;
  const io = memoryIo();
  expect(addModule("context", io, known)).toBe(exitCodes.validationOrDrift);
  expect(exitCodes.validationOrDrift).toBe(6);
  expect(io.state.err.startsWith("opum: ")).toBe(true);
  expect(io.state.err).toContain("this opum was installed with pnpm");
  expect(io.state.err).toContain("opum add and opum update work with npm and bun");
  expect(io.state.err).toContain("Nothing was changed.");
  expect(io.state.err).toContain("pnpm add -g @opum-ai/context@1.4.0");
  expect(known.versionCalls).toEqual([]);
  expect(known.installedCalls).toEqual([]);
  expect(known.runs).toEqual([]);
  expect(readFileSync(record, "utf8").trim().split("\n")).toEqual(['["--version"]']);

  // The other pair member reads opum-context, and yarn uses its global add.
  const contextDir = tempDir("ocore74-partner-");
  const contextRecord = join(contextDir, "opum-context.record");
  writePartnerCommand(contextDir, "opum-context", "2.0.0\n", contextRecord);
  const yarnReal = realInstallerDeps({
    packageRoot,
    path: contextDir,
    platform: process.platform,
  });
  const yarn = refusalDeps({ ok: false, kind: "yarn", detail: packageRoot });
  yarn.commandVersion = yarnReal.commandVersion;
  const yarnIo = memoryIo();
  expect(addModule("tasks", yarnIo, yarn)).toBe(6);
  expect(yarnIo.state.err).toContain("this opum was installed with yarn");
  expect(yarnIo.state.err).toContain("yarn global add @opum-ai/tasks@2.0.0");
  expect(yarnIo.state.err).toContain("opum add and opum update work with npm and bun");
  expect(yarnIo.state.err).toContain("Nothing was changed.");
  expect(yarn.versionCalls).toEqual([]);
  expect(yarn.runs).toEqual([]);

  // Tracker has no partner: the command has no version and no probe runs.
  const trackerDeps = refusalDeps(PNPM);
  const trackerIo = memoryIo();
  expect(addModule("tracker", trackerIo, trackerDeps)).toBe(6);
  expect(trackerIo.state.err).toContain("pnpm add -g @opum-ai/tracker");
  expect(trackerDeps.commandVersionCalls).toEqual([]);
  expect(trackerIo.state.err).not.toContain("@opum-ai/tracker@");
});

test("unknown and unparseable partner versions print no version and no half command", () => {
  const packageRoot = tempDir("ocore74-root-");

  // Unknown: opum-tasks is absent; the legacy quest alias must never be used.
  const legacyDir = tempDir("ocore74-legacy-");
  const legacyRecord = join(legacyDir, "quest.record");
  writePartnerCommand(legacyDir, "quest", "1.4.0\n", legacyRecord);
  const legacyReal = realInstallerDeps({
    packageRoot,
    path: legacyDir,
    platform: process.platform,
  });
  const unknown = refusalDeps(PNPM);
  unknown.commandVersion = legacyReal.commandVersion;
  const unknownIo = memoryIo();
  expect(addModule("context", unknownIo, unknown)).toBe(6);
  expect(unknownIo.state.err).toContain(
    "install @opum-ai/context and @opum-ai/tasks both at the same version",
  );
  expect(unknownIo.state.err).toContain("pnpm add -g");
  expect(unknownIo.state.err).not.toContain("@opum-ai/context@");
  expect(unknownIo.state.err).not.toContain("@opum-ai/tasks@");
  expect(existsSync(legacyRecord)).toBe(false);

  // Unparseable: the partner prints an inexact version, read as unknown.
  const badDir = tempDir("ocore74-bad-version-");
  const badRecord = join(badDir, "opum-tasks.record");
  writePartnerCommand(badDir, "opum-tasks", "v1.4.0\n", badRecord);
  const badReal = realInstallerDeps({
    packageRoot,
    path: badDir,
    platform: process.platform,
  });
  const unparseable = refusalDeps({
    ok: false,
    kind: "yarn",
    detail: packageRoot,
  });
  unparseable.commandVersion = badReal.commandVersion;
  const badIo = memoryIo();
  expect(addModule("context", badIo, unparseable)).toBe(6);
  expect(badIo.state.err).toContain(
    "install @opum-ai/context and @opum-ai/tasks both at the same version",
  );
  expect(badIo.state.err).toContain("yarn global add");
  expect(badIo.state.err).not.toContain("@opum-ai/context@");
  expect(badIo.state.err).not.toContain("1.4.0");
  expect(readFileSync(badRecord, "utf8").trim().split("\n")).toEqual(['["--version"]']);
});

test("real partner commandVersion accepts one exact version and refuses other shapes", () => {
  const packageRoot = tempDir("ocore74-root-");
  const okDir = tempDir("ocore74-cmd-");
  const okRecord = join(okDir, "opum-tasks.record");
  writePartnerCommand(okDir, "opum-tasks", "1.4.0\n", okRecord);
  const okDeps = realInstallerDeps({
    packageRoot,
    path: okDir,
    platform: process.platform,
  });
  expect(okDeps.commandVersion("opum-tasks")).toBe("1.4.0");
  expect(okDeps.commandVersion("opum-context")).toBeNull();

  for (const output of ["v1.4.0\n", "latest\n", "1.4.0\n1.5.0\n", "1.4\n", ""]) {
    const dir = tempDir("ocore74-cmd-");
    const record = join(dir, "opum-tasks.record");
    writePartnerCommand(dir, "opum-tasks", output, record);
    const deps = realInstallerDeps({
      packageRoot,
      path: dir,
      platform: process.platform,
    });
    expect({ output, version: deps.commandVersion("opum-tasks") }).toEqual({
      output,
      version: null,
    });
  }
});

test("the partner --version probe ends after 10 s even when the command ignores SIGTERM", () => {
  const dir = tempDir("ocore74-stubborn-");
  writeNodeCommand(
    dir,
    "opum-tasks",
    [
      '"use strict";',
      'process.on("SIGTERM", () => {});',
      // Ends by itself late, so a probe that waits for it fails instead of hanging.
      "setTimeout(() => process.exit(0), 25_000);",
    ].join("\n"),
  );
  const deps = realInstallerDeps({
    packageRoot: tempDir("ocore74-root-"),
    path: dir,
    platform: process.platform,
  });
  const started = Date.now();
  expect(deps.commandVersion("opum-tasks")).toBeNull();
  expect(Date.now() - started).toBeLessThan(20_000);
});

test("update refusal names both packages at the same new version and runs nothing", () => {
  const io = memoryIo();
  const deps = refusalDeps(PNPM);
  expect(updateAll(io, deps)).toBe(6);
  expect(io.state.err.startsWith("opum: ")).toBe(true);
  expect(io.state.err).toContain("this opum was installed with pnpm");
  expect(io.state.err).toContain("opum add and opum update work with npm and bun");
  expect(io.state.err).toContain("Nothing was changed.");
  expect(io.state.err).toContain(
    "install @opum-ai/context and @opum-ai/tasks both at the same new version",
  );
  expect(io.state.err).not.toContain("@opum-ai/context@");
  expect(io.state.err).not.toContain("@opum-ai/tasks@");
  expect(deps.versionCalls).toEqual([]);
  expect(deps.installedCalls).toEqual([]);
  expect(deps.runs).toEqual([]);
  expect(deps.commandVersionCalls).toEqual([]);

  const yarn = memoryIo();
  const yarnDeps = refusalDeps({ ok: false, kind: "yarn", detail: "/fake/core" });
  expect(updateAll(yarn, yarnDeps)).toBe(6);
  expect(yarn.state.err).toContain("yarn global add");
  expect(yarn.state.err).toContain("@opum-ai/context");
  expect(yarn.state.err).toContain("@opum-ai/tasks");
  expect(yarnDeps.runs).toEqual([]);
});

test("other and unreadable refusals give the folder, npm install and the repair wording", () => {
  const folder = "/fake/checkout/node_modules/@opum-ai/core";
  const otherIo = memoryIo();
  const npmRoot = "/fake/prefix/lib/node_modules";
  const other = refusalDeps({ ok: false, kind: "other", detail: folder, npmRoot });
  expect(addModule("context", otherIo, other)).toBe(6);
  expect(otherIo.state.err.startsWith("opum: ")).toBe(true);
  expect(otherIo.state.err).toContain(`this opum runs from ${folder}`);
  expect(otherIo.state.err).toContain(`the global folder of the npm on PATH is ${npmRoot}`);
  expect(otherIo.state.err).toContain("Use the npm that installed this opum");
  expect(otherIo.state.err).toContain("npm install -g --no-force @opum-ai/core");
  expect(otherIo.state.err).toContain("Nothing was changed.");
  expect(other.versionCalls).toEqual([]);
  expect(other.runs).toEqual([]);

  const updateIo = memoryIo();
  const updateOther = refusalDeps({ ok: false, kind: "other", detail: folder, npmRoot });
  expect(updateAll(updateIo, updateOther)).toBe(6);
  expect(updateIo.state.err).toContain("npm install -g --no-force @opum-ai/core");
  expect(updateOther.versionCalls).toEqual([]);
  expect(updateOther.installedCalls).toEqual([]);
  expect(updateOther.runs).toEqual([]);

  const reason = "npm root -g exited 1: npm ERR! code EACCES";
  const unreadableIo = memoryIo();
  const unreadable = refusalDeps({
    ok: false,
    kind: "unreadable",
    detail: reason,
  });
  expect(addModule("tasks", unreadableIo, unreadable)).toBe(6);
  expect(unreadableIo.state.err).toContain(reason);
  expect(unreadableIo.state.err).toContain("Repair npm or PATH and try again.");
  expect(unreadable.versionCalls).toEqual([]);
  expect(unreadable.runs).toEqual([]);
});

test("opum add keeps exit 1 for an unknown module before detection runs", () => {
  const io = memoryIo();
  let detected = false;
  const deps = refusalDeps(PNPM);
  deps.detect = () => {
    detected = true;
    return PNPM;
  };
  expect(addModule("nope", io, deps)).toBe(1);
  expect(io.state.err).toContain("accepted modules: context, tasks, tracker");
  expect(detected).toBe(false);
  expect(io.state.err.startsWith("opum: ")).toBe(true);
});

test("opum list refuses with exit 6 and never says not installed", () => {
  const cases: Array<[string, ManagerDetection, string]> = [
    ["pnpm", PNPM, "this opum was installed with pnpm"],
    ["yarn", { ok: false, kind: "yarn", detail: "/fake/core" }, "this opum was installed with yarn"],
    [
      "other",
      {
        ok: false,
        kind: "other",
        detail: "/fake/checkout/node_modules/@opum-ai/core",
        npmRoot: "/fake/prefix/lib/node_modules",
      },
      "the global folder of the npm on PATH is /fake/prefix/lib/node_modules",
    ],
    [
      "unreadable",
      { ok: false, kind: "unreadable", detail: "npm is not on PATH" },
      "npm is not on PATH",
    ],
  ];
  for (const [label, detection, expected] of cases) {
    const io = memoryIo();
    const deps = refusalDeps(detection);
    expect({ label, code: listInstalled(io, deps) }).toEqual({ label, code: 6 });
    expect(io.state.err, label).toContain("could not read the installed modules");
    expect(io.state.err, label).toContain(expected);
    expect(io.state.out, label).not.toContain("not installed");
    expect(io.state.out, label).toBe("");
    expect(deps.installedCalls, label).toEqual([]);
  }
});

test("bare opum and --help use PATH presence, not the manager", () => {
  const launcher: LauncherDeps = {
    resolve: () => null,
    detect: (name) =>
      name === "tasks"
        ? { command: "opum-tasks", path: "/bin/opum-tasks", legacy: false }
        : null,
    list: () => [{ command: "opum-tasks", path: "/bin/opum-tasks" }],
    run: () => ({ status: 0, signal: null }),
    rethrowSignal: () => 143,
  };
  const untouched = new Proxy({} as InstallerDeps, {
    get() {
      throw new Error("the manager seam must not be consulted");
    },
  });
  const bare = memoryIo();
  expect(main([], bare, launcher, untouched)).toBe(0);
  expect(bare.state.out).toContain("tasks (opum-tasks)  /bin/opum-tasks");
  const help = memoryIo();
  expect(main(["--help"], help, launcher, untouched)).toBe(0);
  expect(help.state.out).toContain("Usage: opum");
});
