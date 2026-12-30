/**
 * OCORE-84: install/install.ps1. The behaviour tests run with OPUM_INSTALL_PS1=1
 * (the Windows job sets it: Windows PowerShell 5.1 and PowerShell 7; elsewhere
 * pwsh 7). PATH holds only stand-ins for node, git, npm, bun, winget and opum,
 * which record their calls, so no real npm or Core is reached.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative } from "node:path";
import { HELP } from "../src/setup/texts.js";

// Every test that starts PowerShell gets a minute: on GitHub's Windows machines
// the default of 5 seconds was not always enough for one.
const POWERSHELL_MINUTE = 60_000;
setDefaultTimeout(POWERSHELL_MINUTE);

const script = join(__dirname, "..", "install", "install.ps1");
const source = readFileSync(script, "utf8");
const enabled = process.env.OPUM_INSTALL_PS1 === "1";
const windows = process.platform === "win32";
/** What the script prints for a program on PATH: the stand-ins are .cmd files on Windows only. */
const typedName = (name: string) => (windows ? `${name}.cmd` : name);
const shells = windows
  ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), Bun.which("pwsh") ?? "pwsh-is-missing"]
  : [Bun.which("pwsh") ?? "pwsh-is-missing"];

test("install.ps1 is ASCII, has no byte-order mark and no carriage return", () => {
  const odd = (bytes: Buffer) => [...bytes].filter((b) => b > 126 || (b < 32 && b !== 10));
  expect(source.length).toBeGreaterThan(1000);
  expect(odd(readFileSync(script))).toEqual([]);
  expect(odd(Buffer.from("\ufeffa\r\n"))).toEqual([0xef, 0xbb, 0xbf, 13]);
});

test("install.ps1 asks for no elevation, changes no profile or setting, removes only its own probe and temporary folder, and calls no web address", () => {
  const refused = [/\bsudo\b|RunAs|Start-Process|\$PROFILE|SetEnvironmentVariable|\bsetx\b|Set-ExecutionPolicy|Set-ItemProperty|HKCU:|HKLM:/i, /Remove-Item|\bdel\b|\brm\b|Set-Content|Add-Content|Out-File/i, /Invoke-WebRequest|Invoke-RestMethod|WebClient|HttpClient/i];
  expect(refused.filter((rule) => rule.test(source))).toEqual([]);
  expect(["Start-Process x -Verb RunAs", "Remove-Item x", "Invoke-WebRequest x"].map((bad, i) => refused[i]!.test(bad))).toEqual([true, true, true]);
  // Both streams decide whether a person is there; only the global exit code is read.
  expect(source).toContain("$redirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected\n");
  // A stopped install says how to repair it (what a key press shows was measured on Windows, not here).
  expect(source).toContain("if ($installing) { Write-Host $text.Interrupted }");
  expect(source).toContain("Interrupted = 'The install was stopped. If Opum Core does not start, run the same command again.'");
  expect(source.match(/::Delete\([^)]*\)/g)).toEqual(["::Delete($probe)", "::Delete($temporary, $true)"]);
});

test("both install scripts know the options src/setup lists, and print its help", () => {
  const listed = [...HELP.matchAll(/^  (--[a-z-]+)( <list>)?/gm)].map((m) => `${m[1]}${m[2] ? " <list>" : ""}`).sort();
  expect(listed.length).toBe(7);
  const inPs1 = (op: string) => [...source.match(new RegExp(`\\$option ${op} ((?:'--[a-z-]+'(?:, )?)+)`))![1]!.matchAll(/--[a-z-]+/g)].map((m) => m[0]);
  const known = [...inPs1("-cin").map((o) => `${o} <list>`), ...inPs1("-cnotin"), "--help"];
  expect(known.sort()).toEqual(listed);
  // Each line stands in install.sh in single quotes, or in double quotes where it holds an apostrophe.
  const sh = readFileSync(join(__dirname, "..", "install", "install.sh"), "utf8");
  const missing = HELP.split("\n").filter((line) => line && !sh.includes(`'${line.replaceAll("'", `'\\''`)}'`) && !sh.includes(`"${line}"`));
  expect(missing).toEqual([]);
});

/** npm writes its .cmd file with Windows line ends, the other two without. */
const crlf = (text: string) => text.replaceAll("\n", "\r\n");
/** npm's own three command files for Core, word for word as npm 10.9.4 and npm 12.2.3 write them. */
const NPM_SHIMS = {
  "10": {
    sh: `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

case \`uname\` in
    *CYGWIN*|*MINGW*|*MSYS*)
        if command -v cygpath > /dev/null 2>&1; then
            basedir=\`cygpath -w "$basedir"\`
        fi
    ;;
esac

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" "$@"
else 
  exec node  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" "$@"
fi
`,
    cmd: crlf(`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@opum-ai\\core\\bin\\opum.cjs" %*
`),
    ps1: `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}
$ret=0
if (Test-Path "$basedir/node$exe") {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  } else {
    & "$basedir/node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  }
  $ret=$LASTEXITCODE
} else {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  } else {
    & "node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  }
  $ret=$LASTEXITCODE
}
exit $ret
`,
  },
  "12": {
    sh: `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
basedir_win="$basedir"

case \`uname -a\` in
  *CYGWIN*|*MINGW*|*MSYS*)
    if command -v cygpath > /dev/null 2>&1; then
      basedir_win=\`cygpath -w "$basedir"\`
    fi
  ;;
  *WSL2*)
    if command -v wslpath > /dev/null 2>&1; then
      basedir_win="$(wslpath -w "$basedir" 2> /dev/null)"
      if [ $? -ne 0 ] || [ -z "$basedir_win" ]; then
        echo "Error: wslpath failed to convert path. WSL environment may be misconfigured." >&2
        exit 1
      fi
    fi
  ;;
esac

PROG_EXE="$basedir/node.exe"
if ! [ -x "$PROG_EXE" ]; then
  PROG_EXE="$basedir/node"
  if ! [ -x "$PROG_EXE" ]; then
    PROG_EXE=node
    if ! [ -x "$PROG_EXE" ]; then
      PROG_EXE=node.exe
    fi
  fi
fi

exec "$PROG_EXE"  "$basedir_win/node_modules/@opum-ai/core/bin/opum.cjs" "$@"
`,
    cmd: crlf(`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\node_modules\\@opum-ai\\core\\bin\\opum.cjs" %*
`),
    ps1: `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}
$ret=0
if (Test-Path "$basedir/node$exe") {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  } else {
    & "$basedir/node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  }
  $ret=$LASTEXITCODE
} else {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  } else {
    & "node$exe"  "$basedir/node_modules/@opum-ai/core/bin/opum.cjs" $args
  }
  $ret=$LASTEXITCODE
}
exit $ret
`,
  },
} as const;
type NpmShimVersion = keyof typeof NPM_SHIMS;
type NpmShimName = "opum" | "opum.cmd" | "opum.ps1";
type ForeignKind = "file" | "link" | "broken" | "folder" | "npm-form";
const SHIM_NAMES: NpmShimName[] = ["opum", "opum.cmd", "opum.ps1"];

/** A Core entry point that runs one of the stand-in's commands with the same arguments. */
function coreScript(stub: string, tool = "command-npm") {
  return `process.argv = [process.argv[0], process.argv[1], ${JSON.stringify(tool)}, ...process.argv.slice(2)];\nconst file = ${JSON.stringify(stub)};\ndelete require.cache[require.resolve(file)];\nrequire(file);\n`;
}

/** On POSIX the fake Windows .cmd runs the stand-in through a shell preamble, after npm's own bytes. */
function testPreamble(base: string, entry: string) {
  return windows ? "" : `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(base, "stub.cjs"))} node ${JSON.stringify(entry)} "$@"\n`;
}

function writeNpmShims(dir: string, version: NpmShimVersion, preamble: string) {
  const forms = NPM_SHIMS[version];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "opum"), forms.sh);
  chmodSync(join(dir, "opum"), 0o755);
  writeFileSync(join(dir, "opum.cmd"), preamble + forms.cmd);
  chmodSync(join(dir, "opum.cmd"), 0o755);
  writeFileSync(join(dir, "opum.ps1"), forms.ps1);
}

function foreignFileBody(name: NpmShimName, marker: string) {
  if (windows) return name === "opum.ps1" ? `Set-Content -LiteralPath '${marker}' -Value ran\n` : `@echo ran> "${marker}"\r\n`;
  return `#!/bin/sh\necho ran > "${marker}"\n`;
}

interface Foreign {
  name: NpmShimName;
  kind: ForeignKind;
}

const STUB = `
const fs = require("node:fs"), path = require("node:path");
const [tool, ...args] = process.argv.slice(2), env = process.env;
const SHIMS = ${JSON.stringify(NPM_SHIMS)};
const core = 'process.argv = [process.argv[0], process.argv[1], "command-npm", ...process.argv.slice(2)]; const file = ' + JSON.stringify(__filename) + '; delete require.cache[require.resolve(file)]; require(file);';
const writeShims = (dir, version, preamble) => {
  const forms = SHIMS[version] || SHIMS["10"];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "opum"), forms.sh, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "opum.cmd"), (preamble || "") + forms.cmd, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "opum.ps1"), forms.ps1);
};
const log = (entry) => fs.appendFileSync(env.STUB_LOG, JSON.stringify(entry) + "\\n");
const out = (text) => process.stdout.write(text + "\\n");
log({ tool, args, cwd: process.cwd(), path: process.env.PATH || process.env.Path, ...(tool === "npm" ? { force: process.env.npm_config_force } : {}) });
if (tool === "node") {
  if (args[0] === "--version") out("v" + (env.STUB_NODE_VERSION || "22.1.0"));
  else if (args[0] === "-p") { if (env.STUB_NO_ARCH) process.exit(1); out(env.STUB_ARCH || "x64"); }
  else { process.argv = [process.argv[0], ...args]; require(args[0]); }
} else if (tool === "npm" || tool === "bun") {
  process.stderr.write("warning from the stand-in\\n");
  const root = tool === "npm" ? path.join(env.STUB_PREFIX, "node_modules") : path.join(env.STUB_PREFIX, "install", "global", "node_modules");
  if (args[0] === "--version") out("11.0.0");
  else if (args[0] === "root") { if (env.STUB_ROOT_FAIL) process.exit(1); out(env.STUB_ROOT ?? root); }
  else if (args[0] === "config") out(env.STUB_LOGLEVEL || "notice");
  else if (args[0] === "pm" && args[1] === "bin") {
    if (env.STUB_BUN_EMPTY_FIRST && !fs.existsSync(env.STUB_LOG + ".bin")) { fs.writeFileSync(env.STUB_LOG + ".bin", ""); process.exit(1); }
    if (env.STUB_BUN_EMPTY) { process.stderr.write("error: No package.json was found\\n"); process.exit(1); }
    out(env.STUB_BIN_DIR || path.join(env.STUB_PREFIX, "bin"));
  } else if (args[0] === "view" || args[1] === "view") {
    if (tool === "bun" && !fs.existsSync("package.json")) process.exit(1);
    if (env.STUB_VIEW_FAILS_ONCE && !fs.existsSync(env.STUB_LOG + ".failed")) { fs.writeFileSync(env.STUB_LOG + ".failed", ""); process.exit(1); }
    if (env.STUB_VIEW_HANGS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); out(env.STUB_LATEST || "1.0.3"); process.exitCode = Number(env.STUB_VIEW_EXIT || 0); }
  else if (env.STUB_INSTALL_FAILS) process.exit(Number(env.STUB_INSTALL_FAILS));
  else {
    const at = path.join(root, "@opum-ai", "core");
    const pkgThere = fs.existsSync(at);
    const dir = tool === "npm" ? env.STUB_PREFIX : env.STUB_BIN_DIR || path.join(env.STUB_PREFIX, "bin");
    const windows = process.platform === "win32";
    let force = env.npm_config_force !== "false";
    if (args.includes("--force")) force = true;
    if (args.includes("--no-force")) force = false;
    if (tool === "npm") {
      const names = ["opum", "opum.cmd", "opum.ps1"];
      const occupied = names.filter((name) => {
        try { fs.lstatSync(path.join(dir, name)); return true; } catch { return false; }
      });
      // As npm does: with the package absent and force off, a command that is there
      // stops the install; with the package there, npm removes whatever stands there.
      if (!pkgThere && occupied.length && !force) {
        process.stderr.write("npm error EEXIST: file already exists\\n");
        process.exit(1);
      }
      if (pkgThere || force) {
        for (const name of names) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    }
    fs.mkdirSync(path.join(at, "bin"), { recursive: true });
    fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ version: args.at(-1).split("@").at(-1) }));
    if (!env.STUB_NO_COMMAND) {
      if (tool === "npm") {
        const entry = path.join(at, "bin", "opum.cjs");
        const preamble = windows ? "" : "#!/bin/sh\\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(__filename) + " node " + JSON.stringify(entry) + ' "$@"\\n';
        writeShims(dir, env.STUB_SHIM_VERSION || "10", preamble);
      } else {
        const file = path.join(dir, windows ? "opum.cmd" : "opum");
        const run = '"' + process.execPath + '" "' + (windows ? "%~dp0" : "\${0%/*}/") + path.relative(dir, __filename) + '" command-' + tool;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, windows ? "@" + run + " %*\\r\\n" : "#!/bin/sh\\nexec " + run + ' "$@"\\n', { mode: 0o755 });
      }
    }
    if (!env.STUB_NO_ENTRY) fs.writeFileSync(path.join(at, "bin", "opum.cjs"), env.STUB_CRASH ? "syntax error (" : core);
  }
} else if (tool.startsWith("command-")) {
  const folder = tool === "command-bun" ? path.join(env.BUN_INSTALL_GLOBAL_DIR || path.join(env.STUB_PREFIX, "install", "global"), "node_modules") : path.join(env.STUB_PREFIX, "node_modules");
  if (tool === "command-fails" || env.STUB_COMMAND === "fail") process.exit(1);
  if (args[0] === "setup" && args[1] !== "--help") {
    fs.appendFileSync(env.STUB_LOG, JSON.stringify({ tool: "setup", args, env: { path: process.env.PATH || process.env.Path, cwd: process.env.NoDefaultCurrentDirectoryInExePath } }) + "\\n");
    process.exit(Number(env.STUB_SETUP_EXIT || 0));
  }
  if ((tool === "command-nosetup" || env.STUB_COMMAND === "nosetup") && args[1] === "--help") process.exit(6);
  const version = JSON.parse(fs.readFileSync(path.join(folder, "@opum-ai", "core", "package.json"), "utf8")).version;
  // Core 1.0.0 to 1.0.2 know no setup, as the real ones.
  if (args[0] === "setup" && /^1\\.0\\.[0-2]$/.test(version)) process.exit(2);
  if (env.STUB_COMMAND !== "silent") out(tool === "command-rubbish" ? "<html>" : version);
  if (tool === "command-exit1") process.exitCode = 1;
  if (tool === "command-holds") {
    // A child that keeps the output open after this command has ended.
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 45000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
    fs.appendFileSync(env.STUB_PIDS, child.pid + "\\n");
    child.unref();
  }
} else if (tool === "hang") {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
} else if (tool === "pnpm" || tool === "yarn" || tool === "bun-owner") {
  if (env.STUB_TOOL_FAILS) process.exit(1);
  out(env.STUB_TOOL_BIN);
} else if (tool === "opum") {
  if (env.STUB_OPUM_HANGS === args.at(-1)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  if (args[0] === "--version") out(env.STUB_OPUM_VERSION || "1.0.2");
  else if (args[0] === "setup" && args[1] === "--help") {
    if (env.STUB_OPUM_HAS_SETUP) out("Usage: opum setup [options]");
    else process.exitCode = 6;
  }
}
`;

const made: string[] = [];
/** The shells that still run; a test that ran out of time leaves one behind. */
const running = new Set<number>();
const end = (pid: number) => {
  if (windows) spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/T", "/F", "/PID", `${pid}`]);
  else
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It has ended already.
    }
};
const locked: string[] = [];
const icacls = (...args: string[]) => {
  const tool = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  if (spawnSync(tool, args).status !== 0) throw new Error(`icacls ${args.join(" ")} failed`);
};
afterAll(() => {
  for (const pid of running) end(pid);
  for (const dir of made)
    if (existsSync(join(dir, "pids"))) for (const pid of readFileSync(join(dir, "pids"), "utf8").trim().split("\n")) end(Number(pid));
  for (const dir of locked) windows ? icacls(dir, "/remove:d", "*S-1-1-0") : chmodSync(dir, 0o755);
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

interface World {
  /** Stand-ins present on PATH. */
  tools?: string[];
  env?: Record<string, string>;
  installed?: string;
  /** The folder of an opum command owned by another tool, such as pnpm. */
  owner?: string;
  /** Characters the made-up home's name carries. */
  name?: string;
  /** The other tool's opum.cmd calls a bare name that lies in the start folder. */
  probe?: boolean;
  /** Put in front of PATH: relative entries, or folders below the home. */
  path?: string[];
  /** Folders below the made-up home: npm's prefix, where the script starts, and one with .git. */
  at?: string;
  start?: string;
  repo?: string;
  /** The installed Core has lost its command file. */
  broken?: boolean;
  /** Its opum command: not there, one that exits 1, or one that never ends. */
  command?: "missing" | "fails" | "hangs" | "exit1" | "rubbish" | "holds" | "nosetup";
  /** An opum in Volta's own folder, which is not on PATH. */
  volta?: boolean;
  /** npm's folder refuses new files; "commands": only the folder the commands go to. */
  readOnly?: boolean | "commands";
  /** A line that stands in the other tool's opum file. */
  written?: string;
  /** Which npm's three command files follow, 10 or 12. */
  shims?: NpmShimVersion;
  /** One of npm's three command files replaced by another program's. */
  foreign?: Foreign;
}

function world({ tools = ["node", "git", "npm"], env = {}, installed, owner, readOnly, at = "prefix", start = "", repo, name = "", path = [], probe, broken, volta, command, written, shims, foreign }: World) {
  // By its real name, as the script compares the start folder with npm's folder by name.
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), `opum ps1 ${name}`));
  made.push(base);
  const bin = join(base, "stand ins");
  const other = join(base, owner ?? "none");
  mkdirSync(bin);
  mkdirSync(join(base, "tmp"));
  mkdirSync(other, { recursive: true });
  writeFileSync(join(base, "stub.cjs"), STUB);
  const add = (dir: string, tool: string) => {
    // Found from the file's own folder, as cmd.exe reads a .cmd file in the console's code page.
    const stub = relative(dir, join(base, "stub.cjs"));
    const run = `"${process.execPath}" ${windows ? `"%dp0%${stub}"` : `"\${0%/*}/${stub}"`} ${tool}`;
    // npm is looked up as npm.cmd on every system.
    const file = join(dir, tool === "npm" ? "npm.cmd" : windows ? `${tool}.cmd` : tool);
    // npm's opum.cmd starts "node" in quotes from PATH; %~dp0 then names the wrong folder,
    // except in a subroutine. npm's own files do the same.
    const start = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET \"dp0=%~dp0\"\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
    writeFileSync(file, windows ? `${start}${run} %*\r\n` : `#!/bin/sh\nexec ${run} "$@"\n`);
    chmodSync(file, 0o755);
  };
  for (const tool of tools) add(bin, tool);
  if (owner) add(other, "opum");
  if (written) {
    const shim = join(other, windows ? "opum.cmd" : "opum");
    const comment = windows ? "@rem " : "# ";
    writeFileSync(shim, readFileSync(shim, "utf8").replace("\n", `\n${comment}${written}\n`));
  }
  if (probe) {
    writeFileSync(join(base, "opum-probe.cmd"), '@echo ran> "%~dp0probed"\r\n');
    const shim = join(other, "opum.cmd");
    writeFileSync(shim, `@call opum-probe 2>nul\r\n${readFileSync(shim, "utf8")}`);
  }
  // A folder of the home, or the home itself, that PATH names, with its own node.
  const below = (entry: string) => /^(project|node_modules|work|$)/.test(entry);
  for (const folder of path.filter(below)) {
    mkdirSync(join(base, folder), { recursive: true });
    add(join(base, folder), "node");
    const file = join(base, folder, windows ? "node.cmd" : "node");
    writeFileSync(file, readFileSync(file, "utf8").replace(" node ", " project-node "));
  }
  if (volta) {
    mkdirSync(join(base, "volta", "bin"), { recursive: true });
    add(join(base, "volta", "bin"), "opum");
  }
  const prefix = join(base, at);
  const cwd = join(base, start);
  mkdirSync(cwd, { recursive: true });
  if (repo) mkdirSync(join(base, repo, ".git"), { recursive: true });
  if (readOnly) {
    mkdirSync(prefix);
    if (readOnly === "commands") mkdirSync(join(prefix, "node_modules"));
    // S-1-1-0 is everyone; WD and AD are "add a file" and "add a folder".
    if (windows) icacls(prefix, "/deny", "*S-1-1-0:(WD,AD)");
    else chmodSync(prefix, 0o555);
    locked.push(prefix);
  }
  const npmLayout = tools.includes("npm");
  const coreEntry = join(prefix, ...(npmLayout ? [] : ["install", "global"]), "node_modules", "@opum-ai", "core", "bin", "opum.cjs");
  const npmMode = command === "fails" ? "command-fails" : command === "hangs" ? "hang" : command && command !== "missing" ? `command-${command}` : "command-npm";
  const bunMode = command === "hangs" ? "hang" : command ? `command-${command}` : "command-bun";
  if (installed) {
    const core = join(prefix, ...(npmLayout ? [] : ["install", "global"]), "node_modules", "@opum-ai", "core");
    mkdirSync(join(core, "bin"), { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ version: installed }));
    if (!broken) writeFileSync(coreEntry, coreScript(join(base, "stub.cjs"), npmMode));
    if (npmLayout && command !== "missing") writeNpmShims(prefix, shims ?? "10", testPreamble(base, coreEntry));
  }
  if (installed && command !== "missing" && !npmLayout) {
    const dir = join(prefix, "bin");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, !windows ? "opum" : "opum.cmd");
    const stub = relative(dir, join(base, "stub.cjs"));
    const run = `"${process.execPath}" ${windows ? `"%~dp0${stub}"` : `"\${0%/*}/${stub}"`} ${bunMode}`;
    const body = command === "fails" ? (windows ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n") : windows ? `@${run} %*\r\n` : `#!/bin/sh\nexec ${run} "$@"\n`;
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }
  if (foreign) {
    mkdirSync(prefix, { recursive: true });
    if (!installed || command === "missing") writeNpmShims(prefix, shims ?? "10", testPreamble(base, coreEntry));
    const target = join(prefix, foreign.name);
    rmSync(target, { recursive: true, force: true });
    const marker = join(prefix, "foreign-ran");
    if (foreign.kind === "file") {
      writeFileSync(target, foreignFileBody(foreign.name, marker));
      chmodSync(target, 0o755);
    } else if (foreign.kind === "folder") {
      mkdirSync(target);
      writeFileSync(join(target, "keep"), "keep");
    } else if (foreign.kind === "npm-form") {
      const formVersion = shims ?? "10";
      const formPreamble = npmLayout ? testPreamble(base, coreEntry) : "";
      const form = foreign.name === "opum" ? NPM_SHIMS[formVersion].sh : foreign.name === "opum.cmd" ? formPreamble + NPM_SHIMS[formVersion].cmd : NPM_SHIMS[formVersion].ps1;
      writeFileSync(target, form.replace(/@opum-ai([\\/])core/g, "@opum-ai$1other"));
      chmodSync(target, 0o755);
    } else if (foreign.kind === "link") {
      const dest = join(base, "elsewhere.cjs");
      // A valid npm shim elsewhere still belongs to another program because it is a link.
      const linkVersion = shims ?? "10";
      const linkPreamble = npmLayout ? testPreamble(base, coreEntry) : "";
      const linkBody = foreign.name === "opum" ? NPM_SHIMS[linkVersion].sh : foreign.name === "opum.cmd" ? linkPreamble + NPM_SHIMS[linkVersion].cmd : NPM_SHIMS[linkVersion].ps1;
      writeFileSync(dest, linkBody);
      symlinkSync(relative(prefix, dest), target);
    } else {
      symlinkSync(relative(prefix, join(base, "missing-target")), target);
    }
  }
  // The machine's own variables stay, as PowerShell keeps its module cache in one of
  // their folders. PATH and the home folder are replaced.
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|nodefaultcurrentdirectoryinexepath|opum_version|npm_config_.*|bun_install.*|pnpm_home|stub_.*)$/i.test(key)));
  const made_ = {
    base,
    prefix,
    cwd,
    env: {
      ...system,
      PATH: [...path.map((entry) => (below(entry) ? join(base, entry) : entry)), owner ? other : "", bin].filter(Boolean).join(windows ? ";" : ":"),
      HOME: base,
      USERPROFILE: base,
      TEMP: join(base, "tmp"),
      TMP: join(base, "tmp"),
      TMPDIR: join(base, "tmp"),
      STUB_LOG: join(base, "calls"),
      STUB_PREFIX: prefix,
      STUB_TOOL_BIN: other,
      STUB_PIDS: join(base, "pids"),
      VOLTA_HOME: join(base, "volta"),
      SCRIPT: script,
      ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.replace("<home>", base)])),
    } as Record<string, string>,
  };
  for (const [key, value] of Object.entries(made_.env)) if (value === "<unset>") delete made_.env[key];
  return made_;
}

function shell(exe: string, command: string, env: Record<string, string>, cwd = env.HOME, policy = "Bypass", timeout = 85_000) {
  return new Promise<{ code: number | null; out: string; errors: string }>((resolve, reject) => {
    const child = spawn(exe, ["-NoProfile", "-NoLogo", "-ExecutionPolicy", policy, "-Command", command], { env, cwd, stdio: ["pipe", "pipe", "pipe"], timeout, killSignal: "SIGKILL" });
    running.add(child.pid!);
    child.on("exit", () => running.delete(child.pid!));
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    let errors = "";
    child.stderr.on("data", (d) => (errors += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out: out.replace(/\r/g, ""), errors }));
    child.stdin.end();
  });
}

const RUN = "& ([scriptblock]::Create((Get-Content -Raw -LiteralPath $env:SCRIPT)))";

/** Run the script as a person would with options, and report what the window keeps. */
async function run(exe: string, options: string, setup: World = {}, first = "", file = script, own = false) {
  const made = world(setup);
  const tree = () => (existsSync(made.prefix) ? readdirSync(made.prefix, { recursive: true }).map(String).sort() : []);
  const before = tree();
  made.env.SCRIPT = file;
  const command = `${first} $was = (Get-Location).Path; $path = $env:PATH; $threw = $false; $why = ''; try { ${RUN} ${options} } catch { $threw = $true; $why = "$_" }; $moved = (Get-Location).Path -ne $was -or $env:PATH -ne $path -or $env:NoDefaultCurrentDirectoryInExePath; Write-Output "@@ code=$global:LASTEXITCODE threw=$threw moved=$([bool]$moved) $why"`;
  const result = await shell(exe, own ? `& { $LASTEXITCODE = 0; ${command} }` : command, made.env, made.cwd);
  const [said = "", rest = ""] = result.out.split("@@ ");
  const [, end = "", why = ""] = /^(code=\S* threw=\S+ moved=\S+) ?([^]*)$/.exec(rest.trim()) ?? [];
  const calls: { tool: string; args: string[]; cwd?: string; env?: { path: string; cwd?: string }; path?: string; force?: string }[] = existsSync(made.env.STUB_LOG!)
    ? readFileSync(made.env.STUB_LOG!, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return {
    said: said.trim(),
    // A run that printed no last line says what PowerShell itself reported.
    end: end || `exit ${result.code}: ${result.errors.slice(-600)}`,
    why,
    calls,
    installs: calls.filter((c) => (c.tool === "npm" && c.args[0] === "install") || (c.tool === "bun" && c.args[0] === "add")).map((c) => `${c.tool} ${c.args.join(" ")}`),
    setups: calls.filter((c) => c.tool === "setup" || (c.tool === "opum" && c.args[0] === "setup" && c.args[1] !== "--help")).map((c) => c.args.join(" ")),
    unchanged: JSON.stringify(tree()) === JSON.stringify(before),
    prefix: made.prefix,
  };
}

const OK = "code=0 threw=False moved=False";
const STOPPED = "code=1 threw=True moved=False";
const REOPEN = "Then open a new terminal and run the Opum command again.";
const NO_NODE = "Opum needs Node.js 22 or newer, and this computer has no Node.js.";
const BAD_VERSION = (v: string) => `OPUM_VERSION must be a full version from 1.0.3 on, such as 1.0.3. It is "${v}".`;

/** OCORE-98: each of npm's three command files alone replaced by another program's. */
const OCORE98: [string, string, World][] = [
  ...SHIM_NAMES.flatMap((name, i) =>
    [false, true].flatMap((installed) =>
      (windows ? (["file", "folder"] as const) : (["file", "link", "broken", "folder"] as const)).map(
        (kind): [string, string, World] => [
          `${installed ? "with a Core present" : "without Core"}: ${kind} at ${name}`,
          "--yes",
          {
            ...(installed && { installed: "1.0.2" }),
            shims: i % 2 === 0 ? "10" : "12",
            foreign: { name, kind },
          },
        ],
      ),
    ),
  ),
  ["--dry-run with a foreign opum.cmd", "--dry-run", { shims: "10", foreign: { name: "opum.cmd", kind: "file" } }],
  ...SHIM_NAMES.map((name, i): [string, string, World] => [
    `npm's own form at ${name} pointing outside Core`,
    "--yes",
    { shims: i % 2 === 0 ? "10" : "12", foreign: { name, kind: "npm-form" } },
  ]),
];

const HIDDEN = (what: string) => `${what} is only found inside the folder you are in:\n  @FOLDER@\nRun the command again from another folder, for example your home folder.`;
const NO_FOLDER = "npm did not name its global folder.\nRun npm.cmd root -g to see why, then run the Opum command again.";
const NO_ANSWER = "npm could not install Opum Core. The message above says why.\nTo try again, run the same command.";
const inProject = (prefix: string) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\nnpm's global folder lies inside the project folder you are in:\n  ${join(prefix, "node_modules")}\nRun the command again from another folder, for example your home folder.`;

/** Each stop of the plan, section 2.2: what is printed, before "Nothing was changed." */
const stops: [string, string, World, (prefix: string) => string][] = [
  ["a version that is a word", "--yes", { env: { OPUM_VERSION: "latest" } }, () => BAD_VERSION("latest")],
  ["a version below 1.0.3", "--yes", { env: { OPUM_VERSION: "1.0.2" } }, () => BAD_VERSION("1.0.2")],
  ["a version with a leading zero", "--yes", { env: { OPUM_VERSION: "1.00.3" } }, () => BAD_VERSION("1.00.3")],
  ["Node.js 10", "--yes", { env: { STUB_NODE_VERSION: "10.24.1" } }, () => `Opum needs Node.js 22 or newer. This computer has 10.24.1.\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["Node.js 12", "--yes", { env: { STUB_NODE_VERSION: "12.22.12" } }, () => `Opum needs Node.js 22 or newer. This computer has 12.22.12.\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["no Git and no Node.js, of which Git comes first", "--yes", { tools: ["npm"] }, () => `Opum needs Git, and this computer has no Git.\nGet it from https://git-scm.com/downloads\n${REOPEN}`],
  ["a start in the folder that holds the programs", "--yes", { start: "stand ins" }, () => HIDDEN("Git")],
  ["a Node.js that lies in the project", "--yes", { tools: ["git", "npm"], path: ["project/bin"], start: "project" }, () => HIDDEN("Node.js")],
  ["no Node.js, with winget", "--yes", { tools: ["git", "npm", "winget"] }, () => `${NO_NODE}\nInstall it with:\n  winget install OpenJS.NodeJS.LTS\n${REOPEN}`],
  ["no Node.js, without winget", "--yes", { tools: ["git", "npm"] }, () => `${NO_NODE}\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["an old Node.js", "--yes", { env: { STUB_NODE_VERSION: "20.20.2" } }, () => `Opum needs Node.js 22 or newer. This computer has 20.20.2.\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["no Git, with winget", "--yes", { tools: ["node", "npm", "winget"] }, () => `Opum needs Git, and this computer has no Git.\nInstall it with:\n  winget install Git.Git\n${REOPEN}`],
  ["no Git, without winget", "--yes", { tools: ["node", "npm"] }, () => `Opum needs Git, and this computer has no Git.\nGet it from https://git-scm.com/downloads\n${REOPEN}`],
  ["no npm and no Bun", "--yes", { tools: ["node", "git"] }, () => "Opum needs npm, and this computer has no npm.\nIt normally comes with Node.js. Get both from https://nodejs.org/en/download"],
  ["another processor", "--yes", { env: { STUB_ARCH: "ia32" } }, () => "Opum runs on x64 and arm64 processors. This Node.js is built for ia32."],
  ["a node whose -p answer is empty", "--yes", { env: { STUB_NO_ARCH: "1" } }, () => `${NO_NODE}\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["no terminal and no --yes", "--products tasks", {}, (prefix) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\n` + "There is no terminal here to ask questions. To install Opum without questions, run:\n  & ([scriptblock]::Create((irm https://opum.ai/install.ps1))) --yes\nThis installs Core, Tasks and Context, and Tracker if Bun is there."],
  ["a dry run inside a project, refused as the real run is", "--dry-run", { at: "project/prefix", start: "project", repo: "project" }, (prefix) => inProject(prefix)],
  ["a folder npm cannot write to, seen before the lookup", "--yes", { readOnly: true, env: { STUB_VIEW_EXIT: "1" } }, (prefix) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\nnpm can't write to its global folder:\n  ${join(prefix, "node_modules")}\nGive npm a folder of your own:\n  mkdir "$HOME\\npm-global"\n  npm.cmd config set prefix "$HOME\\npm-global"\n  $env:Path = "$HOME\\npm-global;$env:Path"\nAdd that folder to Path in the Windows settings too, so that it stays.\nOr install Node.js with a version manager such as nvm or fnm.\nThen run the Opum command again.`],
  ["a folder npm cannot write to", "--yes", { readOnly: true }, (prefix) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\nnpm can't write to its global folder:\n  ${join(prefix, "node_modules")}\nGive npm a folder of your own:\n  mkdir "$HOME\\npm-global"\n  npm.cmd config set prefix "$HOME\\npm-global"\n  $env:Path = "$HOME\\npm-global;$env:Path"\nAdd that folder to Path in the Windows settings too, so that it stays.\nOr install Node.js with a version manager such as nvm or fnm.\nThen run the Opum command again.`],
  ["a start in a repository that holds npm's folder", "--yes", { at: "project/npm", start: "project/sub", repo: "project" }, (prefix) => inProject(prefix)],
  ["a start in a folder that holds npm's folder", "--yes", { at: "plain/npm", start: "plain" }, (prefix) => inProject(prefix)],
  ["a pnpm Core without setup", "--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm" }, () => `Opum Core 1.0.2 is here already, installed with pnpm. Update it with the same tool:\n  ${typedName("pnpm")} add -g @opum-ai/core@1.0.3\nThen run:\n  ${typedName("opum")} setup`],
  ...([undefined, "1.0.2"] as const).map((installed): (typeof stops)[number] => [`a registry answer below 1.0.3, installed: ${installed ?? "nothing"}`, "--yes", { ...(installed && { installed }), env: { STUB_LATEST: "1.0.2" } }, (prefix) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\nnpm's registry offers Opum Core 1.0.2, and this script needs 1.0.3 or newer.\nIf you use a registry of your own, it may not have the new version yet.`]),
];

/** Every other case: the options and the world it runs in. */
const cases: Record<string, [string, World]> = {
  fresh: ["--yes --products tasks,context", {}],
  fromHome: ["--yes", { at: "AppData/Roaming/npm" }],
  help: ["--help", {}],
  unknown: ["--yes --product tasks", {}],
  noValue: ["--yes --products", {}],
  noValueBeforeOption: ["--skills --yes", {}],
  values: ["--yes --products tasks --skills all --agents claude --no-agents", {}],
  projectPath: ["--yes", { path: ["project/bin", "."], start: "project" }],
  yarnOwner: ["--yes", { tools: ["node", "git", "npm", "yarn"], owner: "global bin" }],
  pnpmOwner: ["--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "another place" }],
  voltaOwner: ["--yes", { owner: "vh/bin", env: { VOLTA_HOME: "<home>/vh" } }],
  userNamedVolta: ["--yes", { owner: "volta/yarn/pnpm" }],
  bunGlobalDir: ["--yes", { tools: ["node", "git", "bun"], env: { BUN_INSTALL_GLOBAL_DIR: "<home>/own" } }],
  already: ["--yes", { installed: "1.0.3" }],
  already12: ["--yes", { installed: "1.0.3", shims: "12" }],
  replacing: ["--yes", { installed: "1.0.2" }],
  replacing12: ["--yes", { installed: "1.0.2", env: { STUB_SHIM_VERSION: "12" } }],
  pinned: ["--yes", { env: { OPUM_VERSION: "1.0.4" } }],
  dryNew: ["--dry-run", {}],
  dryThere: ["--dry-run", { installed: "1.0.3" }],
  dryReadOnly: ["--dry-run", { readOnly: true }],
  broken: ["--yes", { installed: "1.0.3", broken: true }],
  voltaFirst: ["--yes", { volta: true, env: { STUB_NO_ENTRY: "1", STUB_OPUM_VERSION: "1.0.3" } }],
  commandGone: ["--yes", { installed: "1.0.3", command: "missing" }],
  commandFails: ["--yes", { installed: "1.0.3", command: "fails" }],
  commandHangs: ["--yes", { installed: "1.0.3", command: "hangs" }],
  stillNoCommand: ["--yes", { env: { STUB_NO_COMMAND: "1" } }],
  stillFails: ["--yes", { env: { STUB_COMMAND: "fail" } }],
  stillSilent: ["--yes", { env: { STUB_COMMAND: "silent" } }],
  bunReplacing: ["--yes", { tools: ["node", "git", "bun"], installed: "1.0.2", at: "prefix" }],
  bunBroken: ["--yes", { tools: ["node", "git", "bun"], installed: "1.0.3", at: "prefix", command: "fails" }],
  voltaOld: ["--yes", { volta: true, env: { STUB_NO_ENTRY: "1" } }],
  binOfHome: ["--yes", { path: ["node_modules/.bin"] }],
  binAbove: ["--yes", { path: ["work/node_modules/.bin"], start: "work/sub" }],
  homeOnPath: ["--yes", { path: [""] }],
  equalsForm: ["--yes --products=tasks", {}],
  longOption: [`--yes "--bad$([char]7)${"x".repeat(60)}"`, {}],
  cmdAnd: ["--yes --products 'a&calc'", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm", env: { STUB_OPUM_HAS_SETUP: "1" } }],
  cmdVariable: ["--yes --products '%PATH%'", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm", env: { STUB_OPUM_HAS_SETUP: "1" } }],
  bunOnly: ["--yes", { tools: ["node", "git", "bun"] }],
  pnpmWithSetup: ["--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm", env: { STUB_OPUM_HAS_SETUP: "1" } }],
  setupBroken: ["--yes", { installed: "1.0.3", command: "nosetup" }],
  stillBroken: ["--yes", { env: { STUB_COMMAND: "nosetup" } }],
  newerThanAnswer: ["--yes", { installed: "1.0.4" }],
  newerThanOldAnswer: ["--yes", { installed: "1.0.3", env: { STUB_LATEST: "1.0.2" } }],
};

type Result = Awaited<ReturnType<typeof run>>;

const COULD_NOT = "npm could not install Opum Core. The message above says why.";
const BAD_ANSWER = (answer: string) => `npm gave an answer this script can't use: "${answer}". Nothing was changed. Check your npm settings, for example the file .npmrc in your home folder.`;
const UNCHANGED = "To try again, run the same command.\n\nNothing was changed.";

/** Every way npm, Bun or setup can fail: the world, the code, the end of what is said, the setups started. */
const failures: [string, World, number, RegExp | string, number][] = [
  ["the version lookup fails", { env: { STUB_VIEW_EXIT: "1" } }, 1, `${COULD_NOT}\n${UNCHANGED}`, 0],
  ["the version lookup answers nothing", { env: { STUB_LATEST: " " } }, 1, BAD_ANSWER(""), 0],
  ["the version lookup answers garbage", { env: { STUB_LATEST: "<html>\u0007 1.0.\uff13" } }, 1, BAD_ANSWER("<html>  1.0.\uff13"), 0],
  ["the install exits non-zero", { env: { STUB_INSTALL_FAILS: "3" } }, 1, `${COULD_NOT}\nTo try again, run the same command.`, 0],
  ["the install fails over an older Core", { installed: "1.0.2", env: { STUB_INSTALL_FAILS: "3" } }, 1, `${COULD_NOT}\nTo try again, run the same command.`, 0],
  ["the install says 0 and the program is not there", { env: { STUB_NO_ENTRY: "1" } }, 1, /This file of Opum Core is missing:\n  .*opum\.cjs\nInstall Core again with:\n  npm\.cmd install -g --no-force --ignore-scripts @opum-ai\/core@1\.0\.3\nThen run the Opum command again\.$/, 0],
  ["npm cannot say where its folder is", { env: { STUB_ROOT_FAIL: "1" } }, 1, "npm did not name its global folder.\nRun npm.cmd root -g to see why, then run the Opum command again.\n\nNothing was changed.", 0],
  ["npm names no folder", { env: { STUB_ROOT: "" } }, 1, BAD_ANSWER(""), 0],
  ["npm names no full path", { env: { STUB_ROOT: "global" } }, 1, BAD_ANSWER("global"), 0],
  ["the installed program does not start", { env: { STUB_CRASH: "1" } }, 1, /Installing Opum Core 1\.0\.3 \.\.\.\nThe command of Opum Core does not answer:\n  .*opum\.cmd\nInstall Core again with:\n  npm\.cmd install -g --no-force --ignore-scripts @opum-ai\/core@1\.0\.3\nThen run this script again\.$/, 0],
  ["setup exits with 6", { env: { STUB_SETUP_EXIT: "6" } }, 6, /Installing Opum Core 1\.0\.3 \.\.\.$/, 1],
  ["setup exits with 7", { env: { STUB_SETUP_EXIT: "7" } }, 7, /Installing Opum Core 1\.0\.3 \.\.\.$/, 1],
  ["setup ends on Ctrl-C", { env: { STUB_SETUP_EXIT: "130" } }, 130, /Installing Opum Core 1\.0\.3 \.\.\.$/, 1],
  ["Bun's version lookup fails", { tools: ["node", "git", "bun"], env: { STUB_VIEW_EXIT: "1" } }, 1, `${COULD_NOT.replace("npm", "Bun")}\n${UNCHANGED}`, 0],
  ["Bun's install exits non-zero", { tools: ["node", "git", "bun"], env: { STUB_INSTALL_FAILS: "3" } }, 1, `${COULD_NOT.replace("npm", "Bun")}\nTo try again, run the same command.`, 0],
];

/** In one process: run every prefix of the text that parses, and list the ones that reached a stand-in. */
const CUTS = `
$text = [IO.File]::ReadAllText($env:SCRIPT)
$ran = @()
$parsed = 0
for ($n = [int]$env:CUT_FROM; $n -le [int]$env:CUT_TO; $n++) {
    $cut = $text.Substring(0, $n)
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseInput($cut, [ref]$null, [ref]$errors)
    $parsed++
    if ($errors.Count) { continue }
    if (Test-Path -LiteralPath $env:STUB_LOG) { Remove-Item -LiteralPath $env:STUB_LOG }
    try { & ([scriptblock]::Create($cut)) --yes *> $null } catch { $null = $_ }
    if (Test-Path -LiteralPath $env:STUB_LOG) {
        $setup = Get-Content -LiteralPath $env:STUB_LOG | Where-Object { $_ -like '*"tool":"setup"*' }
        $ran += '{0}|{1}' -f $n, [bool]($setup -like '*"--yes"*')
    }
}
Write-Output "@@ $parsed $($ran -join ' ')"
`;

/** Every cut of the last `last` lengths, in parts side by side: one process alone takes longer than its limit on a slow machine. */
async function cuts(exe: string, text: string, last = text.length) {
  const first = Math.max(1, text.length - last + 1);
  const parts = 4;
  const size = Math.ceil((text.length - first + 1) / parts);
  const results = await Promise.all(
    Array.from({ length: parts }, async (_, part) => {
      const from = first + part * size;
      const made = world({ installed: "1.0.3" });
      const file = join(made.base, "cut.ps1");
      writeFileSync(file, text);
      writeFileSync(join(made.base, "driver.ps1"), CUTS);
      const env = { ...made.env, SCRIPT: file, CUT_FROM: String(from), CUT_TO: String(Math.min(text.length, from + size - 1)) };
      const result = await shell(exe, `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${join(made.base, "driver.ps1")}')))`, env, undefined, undefined, 200_000);
      if (!result.out.includes("@@ ")) throw new Error(`the cuts from ${from} on ended with ${result.code}: ${result.errors.slice(0, 500)}`);
      const [parsed, ...ran] = (result.out.split("@@ ")[1] ?? "").trim().split(" ");
      return { parsed: Number(parsed), ran: ran.filter((one) => one !== "") };
    }),
  );
  // In order, so the cuts that ran are listed as one process would list them.
  return { parsed: results.reduce((sum, one) => sum + one.parsed, 0), ran: results.flatMap((one) => one.ran) };
}

const windowCopy = join(mkdtempSync(join(tmpdir(), "opum window ")), "window.ps1");
made.push(dirname(windowCopy));
writeFileSync(windowCopy, source.replace(/\$redirected = \[.*\n/, "$redirected = $false\n"));

/** Windows: the session lets go of its console, and stops if it still has one. */
const NO_CONSOLE = `Add-Type -Namespace T -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool FreeConsole(); [DllImport("kernel32.dll")] public static extern uint GetConsoleCP();'; [void][T.K]::FreeConsole(); if ([T.K]::GetConsoleCP() -ne 0) { throw 'still a console' };`;

/** The same script in the usual form, one function called on the last line. */
const oldForm = source
  .replace("$opumSetupArgs = $args\n& {\n", "")
  .replace("$opumSetupArgs |", "$args |")
  .replace(/\$saved = [^]*$/, "Install-Opum @args\n");

const STATIC = `
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:SCRIPT, [ref]$null, [ref]$null)
$exits = $ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.ExitStatementAst] }, $true)
$codes = $ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.AssignmentStatementAst] -and $a.Left.Extent.Text -match 'LASTEXITCODE' }, $true)
$local = @($ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.VariableExpressionAst] -and $a.VariablePath.UserPath -match 'LASTEXITCODE' }, $true) | Where-Object { $_.VariablePath.UserPath -ne 'global:LASTEXITCODE' })
$looked = $ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.CommandAst] -and $a.GetCommandName() -eq 'Find-Program' }, $true) | ForEach-Object { $_.CommandElements[1].Value } | Sort-Object -Unique
Import-Module PSScriptAnalyzer -ErrorAction Stop
$rules = @{ IncludeDefaultRules = $true; Rules = @{ PSUseCompatibleSyntax = @{ Enable = $true; TargetVersions = @('5.1', '7.0') } } }
$found = @(Invoke-ScriptAnalyzer -Path $env:SCRIPT -Settings $rules)
$control = @(Invoke-ScriptAnalyzer -ScriptDefinition 'Write-Host x' -Settings $rules).RuleName
$found | ForEach-Object { Write-Output "$($_.RuleName) line $($_.Line)" }
Write-Output "@@ exit=$(@($exits).Count) codes=$(@($codes).Count) local=$($local.Count) analyzer=$($found.Count) control=$control looked=$($looked -join ',')"
`;

describe.skipIf(!enabled)("install.ps1 in PowerShell", () => {
  test("parses, has no exit, sets only the global exit code and passes PSScriptAnalyzer", async () => {
    const file = world({}).base;
    writeFileSync(join(file, "static.ps1"), STATIC);
    for (const exe of shells) {
      const result = await shell(exe, `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${join(file, "static.ps1")}')))`, { ...(process.env as Record<string, string>), SCRIPT: script });
      expect(result.out).toMatch(/@@ exit=0 codes=[1-9]\d* local=0 analyzer=0 control=PSAvoidUsingWriteHost looked=bun,git,node,npm\.cmd,opum,winget\n/);
    }
  }, 60_000);

  const real = (folder: string, extra: Record<string, string>): Record<string, string> => ({ ...(process.env as Record<string, string>), USERPROFILE: folder, SCRIPT: script, ...extra });

  test.skipIf(!windows)("stops within its limit when npm's registry refuses", async () => {
    for (const exe of shells) {
      const started = Date.now();
      const result = await shell(exe, `${RUN} --dry-run`, real(world({}).base, { npm_config_registry: "http://127.0.0.1:1/" }));
      expect(result.out).toContain("To try again, run the same command.");
      expect(result.code).toBe(1);
      expect(Date.now() - started).toBeLessThan(30_000);
    }
  }, 90_000);

  // These two ask the real registry. Until 1.0.3 is on npm the script refuses what it
  // offers, after the same questions; from then on only the command itself is right.
  const dryRun = (result: { out: string; code: number | null }, line: RegExp) => {
    if (/^npm's registry offers Opum Core 1\.0\.[0-2], and this script needs 1\.0\.3 or newer\.$/m.test(result.out)) {
      expect(result.out).toEndWith("\nNothing was changed.\n");
      expect(result.code).toBe(1);
      return;
    }
    expect(result.out).toMatch(line);
    expect(result.code).toBe(0);
  };

  test.skipIf(!windows)("asks a real Bun that has installed nothing, on a machine without npm", async () => {
    const base = world({}).base;
    const tools = join(base, "real node");
    mkdirSync(tools);
    copyFileSync(Bun.which("node")!, join(tools, "node.exe"));
    const env = real(base, { BUN_INSTALL: join(base, "bun home") });
    for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
    env.PATH = [tools, dirname(Bun.which("git")!), dirname(process.execPath)].join(";");
    for (const exe of shells) {
      const result = await shell(exe, `${RUN} --dry-run`, env);
      dryRun(result, /The script would run:\n  bun add -g --ignore-scripts @opum-ai\/core@\d+\.\d+\.\d+\n/);
    }
  }, 90_000);

  // The real node, Git and npm of a Windows machine; a dry run writes nothing.
  test.skipIf(!windows)("reads the real tools of a Windows machine in a dry run", async () => {
    for (const exe of shells) {
      const empty = world({}).base;
      const env = { ...(process.env as Record<string, string>), npm_config_prefix: join(empty, "prefix"), SCRIPT: script };
      const result = await shell(exe, `${RUN} --dry-run`, env);
      dryRun(result, /Nothing is changed\. The script would run:\n  npm\.cmd install -g --no-force --ignore-scripts @opum-ai\/core@\d+\.\d+\.\d+\n/);
      expect(existsSync(join(empty, "prefix", "node_modules", "@opum-ai"))).toBe(false);
    }
  }, 90_000);

  // OCORE-84: npm puts opum.ps1, opum.cmd and opum side by side. Typed as `opum`,
  // Windows PowerShell takes the .ps1, which its default policy "Restricted" refuses;
  // `opum.cmd` is no PowerShell script. Measured with the real npm of the job: a small
  // package with a command goes into a temporary global folder, that folder first on
  // PATH, and both commands run under -ExecutionPolicy Restricted, which only the
  // started process gets; the machine's policy is never changed.
  test.skipIf(!windows)("runs opum.cmd, and refuses opum, under the policy Windows ships", async () => {
    const exe = shells[0]!;
    const base = world({}).base;
    const pkg = join(base, "package");
    mkdirSync(pkg);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "opum-policy-probe", version: "9.9.9", bin: { opum: "cli.cjs" } }));
    // Without its first line npm's opum.cmd wouldn't start Node.js.
    writeFileSync(join(pkg, "cli.cjs"), '#!/usr/bin/env node\nif (process.argv[2] === "--version") process.stdout.write("9.9.9\\n"); else process.exitCode = 7;\n');
    const home = join(base, "home");
    mkdirSync(home);
    const prefix = join(base, "prefix");
    const system = process.env.SystemRoot ?? "C:\\Windows";
    const nodeDir = dirname(Bun.which("node")!);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|npm_config_.*)$/i.test(key))) as Record<string, string>;
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      HOMEDRIVE: parse(home).root.replace(/\\$/, ""),
      HOMEPATH: home.slice(parse(home).root.length - 1),
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      npm_config_userconfig: join(home, ".npmrc"),
      npm_config_cache: join(home, "npm-cache"),
      npm_config_prefix: prefix,
      PATH: [nodeDir, join(system, "System32"), system].join(";"),
    });
    // The real npm installs into the temporary folder, and no machine setting is read.
    const guard = "if ($HOME -ne $env:USERPROFILE) { throw \"HOME is $HOME\" }; $settings = \"$(& npm.cmd config get userconfig)\".Trim(); if (-not $settings.StartsWith($env:USERPROFILE)) { throw \"settings are $settings\" }";
    const install = await shell(exe, `${guard}; & npm.cmd install -g --no-audit --no-fund '${pkg}'; Write-Output "@@ code=$LASTEXITCODE"`, env, home);
    const installed = install.out.split("@@ ")[1]?.trim();
    if (installed !== "code=0") console.log(install.out, install.errors.slice(-600));
    expect(installed).toBe("code=0");
    // The global folder first on PATH, so that a bare opum resolves there.
    const first = { ...env, PATH: [prefix, ...env.PATH!.split(";")].join(";") };
    const refused = await shell(exe, "opum --version", first, home, "Restricted");
    const fine = await shell(exe, '$said = & opum.cmd --version; Write-Output "@@ code=$LASTEXITCODE said=$said"', first, home, "Restricted");
    const answer = fine.out.split("@@ ")[1]?.trim();
    // The refusal's error id, not a translated sentence; the version proves whether it ran.
    const said = `${refused.out}\n${refused.errors}`;
    const id = said.match(/FullyQualifiedErrorId\s*:\s*(UnauthorizedAccess|PSSecurityException)/)?.[1] ?? said.match(/(UnauthorizedAccess|PSSecurityException)/)?.[1];
    if (refused.code !== 1 || !id || said.includes("9.9.9") || answer !== "code=0 said=9.9.9") {
      console.log(`opum --version: code=${refused.code}`, refused.out, refused.errors, `opum.cmd --version: code=${fine.code}`, fine.out, fine.errors);
    }
    expect([refused.code, id]).toEqual([1, expect.stringMatching(/^(UnauthorizedAccess|PSSecurityException)$/)]);
    expect(said).not.toContain("9.9.9");
    expect(answer).toBe("code=0 said=9.9.9");
  }, 90_000);

  test("control: the usual decoding garbles that folder on each of those code pages", async () => {
    for (const exe of shells) {
      for (const page of [437, 850]) {
        const made = world({ name: "Jos\u00e9 \u00dc " });
        const first = `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(${page});`;
        const result = await shell(exe, `${first} $read = "$(& npm.cmd root -g)"; Write-Output "@@ $([Console]::OutputEncoding.CodePage) $($read -eq (Join-Path $env:STUB_PREFIX 'node_modules'))"`, made.env);
        expect(result.out.split("@@ ")[1]?.trim()).toBe(`${page} False`);
      }
    }
  }, 60_000);

  test.skipIf(!windows)("lets another tool's opum.cmd take nothing from the person's folder", async () => {
    for (const exe of shells) {
      // The control: without the setting, cmd.exe runs the file in the start folder.
      const made = world({ owner: "pnpm", probe: true });
      const marker = join(made.base, "probed");
      await shell(exe, `& '${join(made.base, "pnpm", "opum.cmd")}' --version`, made.env);
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      const command = `${RUN} --yes`;
      const tools = world({ tools: ["node", "git", "npm", "pnpm"], owner: "pnpm", probe: true, env: { STUB_OPUM_HAS_SETUP: "1" } });
      expect((await shell(exe, command, tools.env)).code).toBe(0);
      expect(readFileSync(tools.env.STUB_LOG!, "utf8")).toContain('"args":["setup","--yes"]');
      expect(existsSync(join(tools.base, "probed"))).toBe(false);
    }
  }, 60_000);

  describe.each(shells)("%s", (exe) => {
    const got: Record<string, Result> = {};
    let stopped: Result[] = [];
    let whole: Awaited<ReturnType<typeof cuts>>;
    let control: typeof whole;
    let failedCode: number | null = null;
    let fineCode: number | null = null;
    const failed: Result[] = [];
    let hung: Result;
    let emptyBun: Result;
    let windowStop: Result;
    let windowSetup: Result;
    const foreign: Result[] = [];
    const ocore98: Record<string, Result> = {};
    // PowerShell 7 can start no program once it has let go of its console; see the control below.
    const consoleless = !windows || exe.toLowerCase().endsWith("powershell.exe");

    beforeAll(async () => {
      const jobs: (() => Promise<void>)[] = [
        async () => void (whole = await cuts(exe, source)),
        async () => void (control = await cuts(exe, oldForm, 300)),
        ...Object.entries(cases).map(([name, [options, setup]]) => async () => void (got[name] = await run(exe, options, setup))),
        ...OCORE98.map(([name, options, setup]) => async () => void (ocore98[name] = await run(exe, options, setup))),
        ...stops.map(([, options, setup], i) => async () => void (stopped[i] = await run(exe, options, setup))),
        // The real exit code of powershell -Command, without the catching run() does.
        async () => void (failedCode = (await shell(exe, `${RUN} --yes`, world({ env: { STUB_SETUP_EXIT: "7" } }).env)).code),
        async () => void (fineCode = (await shell(exe, `${RUN} --yes`, world({}).env)).code),
        // Each failure twice: the second time the caller has a $LASTEXITCODE = 0 of its own.
        ...failures.flatMap(([, setup], i) => [false, true].map((own) => async () => void (failed[i * 2 + Number(own)] = await run(exe, "--yes", setup, "", script, own)))),
        async () => void (hung = await run(exe, "--yes", { env: { STUB_VIEW_HANGS: "1" } })),
        async () => void (emptyBun = await run(exe, "--yes", { tools: ["node", "git", "bun"], at: ".bun", env: { STUB_BUN_EMPTY: "1" } })),
        // As in a person's window: the copy takes it that nothing is redirected.
        async () => void (windowStop = await run(exe, "", { env: { STUB_ARCH: "ia32" } }, "", windowCopy)),
        async () => void (windowSetup = await run(exe, "", { env: { STUB_SETUP_EXIT: "7" } }, "", windowCopy)),
        // A home with letters outside ASCII, on an old code page; once without a console.
        ...[437, 850].flatMap((page) =>
          ["npm", "bun"].map((tool) => async () =>
            void foreign.push(await run(exe, "--yes", { name: "Jos\u00e9 \u0142 ", tools: ["node", "git", tool] }, `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(${page});`)),
          ),
        ),
        ...(consoleless ? [async () => void foreign.push(await run(exe, "--yes", { name: "Jos\u00e9 \u0142 ", installed: "1.0.3" }, windows ? NO_CONSOLE : ""))] : []),
      ];
      await Promise.all(Array.from({ length: 6 }, async () => {
        for (let job = jobs.shift(); job; job = jobs.shift()) await job();
      }));
    }, 240_000);

    test("a cut copy runs nothing: only the whole text does, with its options", () => {
      expect(whole.parsed).toBe(source.length);
      expect(whole.ran).toEqual([`${source.length - 1}|True`, `${source.length}|True`]);
    });

    test("control: the same test catches the usual form, which runs when cut", () => {
      expect(control.parsed).toBe(300);
      expect(control.ran.length).toBeGreaterThan(2);
      expect(control.ran.filter((r) => r.endsWith("False")).length).toBeGreaterThan(0);
    });

    test.each(stops.map(([name], i) => [name, i] as const))("stops on %s and changes nothing", (_, i) => {
      const result = stopped[i]!;
      const said = result.said.replace(/(Using npm \S+ at ).*npm\.cmd/, "$1@NPM@").replace(/^(.* is only found inside the folder you are in:\n  ).*\n/, "$1@FOLDER@\n");
      expect(said).toBe(`${stops[i]![3](result.prefix)}\n\nNothing was changed.`);
      expect([result.end, result.installs, result.setups, result.unchanged]).toEqual([STOPPED, [], [], true]);
    });

    test("installs the newest Core by its number and hands the options to setup", () => {
      const r = got.fresh!;
      expect(r.said).toMatch(/^Using npm 11\.0\.0 at .*npm\.cmd\nIts global folder is .*node_modules\nInstalling Opum Core 1\.0\.3 \.\.\.$/);
      expect([r.end, r.installs, r.setups]).toEqual([OK, ["npm install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3"], ["setup --yes --products tasks,context"]]);
      // npm starts at the root of the drive, where no project's settings lie.
      const npm = r.calls.filter((c) => c.tool === "npm").map((c) => c.cwd);
      expect(new Set(npm)).toEqual(new Set([parse(dirname(r.prefix)).root]));
      // So does the node it asks for its version and processor.
      expect(new Set(r.calls.filter((c) => c.tool === "node" && c.args[0]!.startsWith("-")).map((c) => c.cwd))).toEqual(new Set(npm));
    });

    test("installs from a start in home, with npm's folder in AppData/Roaming/npm below it", () => {
      expect([got.fromHome!.end, got.fromHome!.installs, got.fromHome!.setups]).toEqual([OK, ["npm install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3"], ["setup --yes"]]);
    });

    test("prints help and refuses a wrong or an unfinished option before anything is installed", () => {
      expect(got.help!.said).toStartWith("Usage: opum setup [options]\n");
      expect([got.help!.end, got.help!.calls]).toEqual([OK, []]);
      expect(got.unknown!.said).toBe('opum: unknown option "--product". Run opum.cmd setup --help.');
      expect(got.noValue!.said).toBe("opum: --products needs a list. Run opum.cmd setup --help.");
      expect(got.noValueBeforeOption!.said).toBe("opum: --skills needs a list. Run opum.cmd setup --help.");
      for (const r of [got.unknown!, got.noValue!, got.noValueBeforeOption!]) expect([r.end, r.calls]).toEqual(["code=2 threw=True moved=False", []]);
      expect(got.values!.setups).toEqual(["setup --yes --products tasks --skills all --agents claude --no-agents"]);
    });

    test("leaves relative and in-project PATH folders out, and tells cmd.exe not to look here", () => {
      const r = got.projectPath!;
      expect([r.end, r.setups]).toEqual([OK, ["setup --yes"]]);
      expect(r.calls.filter((c) => c.tool === "project-node")).toEqual([]);
      const setup = r.calls.find((c) => c.tool === "setup")!.env!;
      expect(setup.cwd).toBe("1");
      expect(setup.path).not.toContain("project");
    });

    test("knows another tool by its own global folder, not by a folder's name", () => {
      for (const [name, tool] of [["yarnOwner", `${typedName("yarn")} global add`], ["pnpmOwner", `${typedName("pnpm")} add -g`], ["voltaOwner", "volta install"]] as const) {
        expect(got[name]!.said).toEndWith(`\n  ${tool} @opum-ai/core@1.0.3\nThen run:\n  ${typedName("opum")} setup\n\nNothing was changed.`);
        expect(got[name]!.installs).toEqual([]);
      }
      expect(got.userNamedVolta!.installs).toEqual(["npm install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3"]);
    });

    test("follows BUN_INSTALL_GLOBAL_DIR", () => {
      expect(got.bunGlobalDir!.said).toContain(`Its global folder is ${join(got.bunGlobalDir!.prefix, "..", "own", "node_modules")}\n`);
    });

    test.each(failures.map(([name], i) => [name, i] as const))("when %s, reports the code and no success", (_, i) => {
      const [, , code, said, setups] = failures[i]!;
      for (const result of [failed[i * 2]!, failed[i * 2 + 1]!]) {
        expect([result.end, result.setups.length]).toEqual([`code=${code} threw=True moved=False`, setups]);
        // The second sentence only where this script printed why: not after setup's own end.
        const silent = setups > 0;
        expect(result.why).toBe(`The Opum installer stopped with code ${code}.${silent ? "" : " The message above says why."}`);
        if (typeof said === "string") expect(result.said).toEndWith(said);
        else expect(result.said).toMatch(said);
        expect(result.said).not.toContain("already installed");
      }
    });

    test("ends a version lookup that never answers, after about 15 seconds", () => {
      expect([hung.end, hung.installs]).toEqual([STOPPED, []]);
      expect(hung.said).toEndWith("npm could not install Opum Core.\nTo try again, run the same command.\n\nNothing was changed.");
      // Nothing above says why, so the stop doesn't point there.
      expect(hung.why).toBe("The Opum installer stopped with code 1.");
    });

    test("works with a Bun that has installed nothing yet, and leaves no temporary folder", () => {
      expect([emptyBun.end, emptyBun.installs, emptyBun.setups]).toEqual([OK, ["bun add -g --ignore-scripts @opum-ai/core@1.0.3"], ["setup --yes"]]);
      expect(emptyBun.said).toContain(`Its global folder is ${join(emptyBun.prefix, "install", "global", "node_modules")}\n`);
      expect(readdirSync(join(dirname(emptyBun.prefix), "tmp")).filter((name) => name.startsWith("opum-"))).toEqual([]);
    });

    test("in a person's window sets the code and does not throw", () => {
      expect([windowStop.end, windowSetup.end]).toEqual(["code=1 threw=False moved=False", "code=7 threw=False moved=False"]);
    });

    test.skipIf(consoleless)("control: without its console, PowerShell 7 cannot start even a bare node", async () => {
      const result = await shell(exe, `${NO_CONSOLE} $said = try { "$(& node --version)" } catch { "$_" }; Write-Output "@@ $said"`, world({}).env);
      expect(result.out.split("@@ ")[1]).toContain("getting the console mode");
    }, 30_000);

    test("installs below a home with letters outside ASCII, on any code page and without a console", () => {
      expect(foreign.map((r) => [r.end, r.installs.length, r.setups, r.end === OK ? "" : r.why])).toEqual(Array(consoleless ? 5 : 4).fill([OK, expect.any(Number), ["setup --yes"], ""]));
      expect(foreign.map((r) => r.installs.length).sort()).toEqual(consoleless ? [0, 1, 1, 1, 1] : [1, 1, 1, 1]);
    });

    test("installs again where the command is missing, fails or never answers", () => {
      for (const r of [got.commandGone!, got.commandFails!, got.commandHangs!]) {
        expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
        expect(r.said).not.toContain("already installed");
      }
    });

    test("ends with 1 when npm says it worked and the command still does not answer", () => {
      for (const r of [got.stillNoCommand!, got.stillFails!, got.stillSilent!]) expect([r.end, r.setups]).toEqual([STOPPED, []]);
      expect(got.stillNoCommand!.said).toContain(`This file of Opum Core is missing:\n  ${join(got.stillNoCommand!.prefix, "opum.cmd")}\n`);
      for (const r of [got.stillFails!, got.stillSilent!]) expect(r.said).toContain(`The command of Opum Core does not answer:\n  ${join(r.prefix, "opum.cmd")}\nInstall Core again with:\n  npm.cmd install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\nThen run this script again.`);
    });

    test("a broken Core with Bun stops and leaves the repair to the person", () => {
      expect([got.bunBroken!.end, got.bunBroken!.installs, got.bunBroken!.setups]).toEqual([STOPPED, [], []]);
      expect(got.bunBroken!.said).toContain("Opum Core is installed, but it doesn't start. Repairing with Bun also installs your other global Bun packages again. Changes you made inside them are lost.\nTo repair it, run this command, and then this script again:\n  bun add -g --force --ignore-scripts @opum-ai/core@1.0.3\n\nNothing was changed.");
    });

    test("installs again a Core that has lost its command file", () => {
      const r = got.broken!;
      expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
      expect(r.said).toContain("Installing Opum Core 1.0.3 ...");
    });

    test("starts Volta's own opum when npm's folder does not get Core, and only the version it installed", () => {
      expect([got.voltaFirst!.end, got.voltaFirst!.setups]).toEqual([OK, ["setup --yes"]]);
      expect([got.voltaOld!.end, got.voltaOld!.setups]).toEqual([STOPPED, []]);
      expect(got.voltaOld!.said).toContain("This file of Opum Core is missing:");
    });

    test("runs no node from the home, or from node_modules/.bin here or above", () => {
      for (const r of [got.binOfHome!, got.binAbove!, got.homeOnPath!]) {
        expect([r.end, r.setups]).toEqual([OK, ["setup --yes"]]);
        expect(r.calls.filter((c) => c.tool === "project-node")).toEqual([]);
      }
    });

    test("hands another tool's opum no character that cmd.exe would read itself", () => {
      for (const [r, value] of [[got.cmdAnd!, "a&calc"], [got.cmdVariable!, "%PATH%"]] as const) {
        expect([r.end, r.setups]).toEqual(["code=2 threw=True moved=False", []]);
        expect(r.said).toEndWith(`opum: unknown option "${value}". Run opum.cmd setup --help.`);
      }
    });

    test("takes the options and prints the help of src/setup", () => {
      expect(got.help!.said).toBe(HELP.trimEnd());
      expect([got.equalsForm!.end, got.equalsForm!.calls]).toEqual(["code=2 threw=True moved=False", []]);
      expect(got.longOption!.said).toBe(`opum: unknown option "--bad${"x".repeat(35)}". Run opum.cmd setup --help.`);
      expect(got.equalsForm!.why).toBe("The Opum installer stopped with code 2. The message above says why.");
    });

    test("asks npm for the newest version with one quick retry", () => {
      const view = got.fresh!.calls.find((c) => c.tool === "npm" && c.args[0] === "view")!;
      expect(view.args.slice(3)).toEqual(["--fetch-retries=1", "--fetch-retry-mintimeout=500", "--fetch-retry-maxtimeout=500", "--fetch-timeout=7000"]);
    });

    test("leaves a current Core, replaces an older one and takes OPUM_VERSION", () => {
      expect(got.already!.said).toEndWith("\nOpum Core 1.0.3 is already installed.");
      expect([got.already!.end, got.already!.installs, got.already!.setups]).toEqual([OK, [], ["setup --yes"]]);
      expect(got.replacing!.said).toEndWith("\nReplacing Opum Core 1.0.2 with 1.0.3 ...");
      expect(got.bunReplacing!.said).toEndWith("\nReplacing Opum Core 1.0.2 with 1.0.3 ...");
      expect([got.bunReplacing!.end, got.bunReplacing!.installs]).toEqual([OK, ["bun add -g --ignore-scripts @opum-ai/core@1.0.3"]]);
      expect(got.pinned!.installs).toEqual(["npm install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.4"]);
      expect(got.pinned!.calls.filter((c) => c.args[0] === "view")).toEqual([]);
    });

    test("accepts npm's own three command files as npm 10 and 12 write them, and updates with them", () => {
      for (const [name, version] of [["already", "10"], ["already12", "12"]] as const) {
        const r = got[name]!;
        expect([r.end, r.installs, r.setups]).toEqual([OK, [], ["setup --yes"]]);
        const preamble = testPreamble(dirname(r.prefix), join(r.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs"));
        expect(readFileSync(join(r.prefix, "opum"), "utf8")).toBe(NPM_SHIMS[version].sh);
        expect(readFileSync(join(r.prefix, "opum.cmd"), "utf8")).toBe(preamble + NPM_SHIMS[version].cmd);
        expect(readFileSync(join(r.prefix, "opum.ps1"), "utf8")).toBe(NPM_SHIMS[version].ps1);
      }
      for (const [name, version] of [["replacing", "10"], ["replacing12", "12"]] as const) {
        const r = got[name]!;
        expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
        expect(r.installs[0]).toContain(" --no-force ");
        expect(r.calls.find((c) => c.tool === "npm" && c.args[0] === "install")!.force).toBe("false");
        const preamble = testPreamble(dirname(r.prefix), join(r.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs"));
        expect(readFileSync(join(r.prefix, "opum"), "utf8")).toBe(NPM_SHIMS[version].sh);
        expect(readFileSync(join(r.prefix, "opum.cmd"), "utf8")).toBe(preamble + NPM_SHIMS[version].cmd);
        expect(readFileSync(join(r.prefix, "opum.ps1"), "utf8")).toBe(NPM_SHIMS[version].ps1);
      }
    });

    test("keeps a healthy Core that is newer than the registry's answer", () => {
      expect(got.newerThanAnswer!.said).toEndWith("\nOpum Core 1.0.4 is already installed.");
      expect([got.newerThanAnswer!.end, got.newerThanAnswer!.installs, got.newerThanAnswer!.setups]).toEqual([OK, [], ["setup --yes"]]);
      expect(got.newerThanOldAnswer!.said).toEndWith("\nOpum Core 1.0.3 is already installed.");
      expect([got.newerThanOldAnswer!.end, got.newerThanOldAnswer!.installs, got.newerThanOldAnswer!.setups]).toEqual([OK, [], ["setup --yes"]]);
    });

    test("a Core whose setup doesn't start is installed again, and one that stays broken is named", () => {
      expect([got.setupBroken!.end, got.setupBroken!.installs, got.setupBroken!.setups]).toEqual([OK, ["npm install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3"], ["setup --yes"]]);
      expect(got.setupBroken!.said).toContain("Installing Opum Core 1.0.3 ...");
      expect(got.stillBroken!.said).toContain(`The command of Opum Core does not answer:\n  ${join(got.stillBroken!.prefix, "opum.cmd")}\nInstall Core again with:\n  npm.cmd install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\nThen run this script again.`);
      expect([got.stillBroken!.end, got.stillBroken!.setups]).toEqual([STOPPED, []]);
    });

    test.each(OCORE98.map(([name, , setup]) => [name, setup] as const))("stops before npm replaces another program's command: %s", (name, setup) => {
      const r = ocore98[name]!;
      const shim = setup.foreign!.name;
      const kind = setup.foreign!.kind;
      const path = join(r.prefix, shim);
      expect(r.said).toBe(`Another program named opum is already there:\n  ${path}\nnpm would remove it, so nothing was changed.\nMove or rename it, then run this again.`);
      expect([r.end, r.installs, r.setups, r.unchanged]).toEqual([STOPPED, [], [], true]);
      expect(existsSync(join(r.prefix, "foreign-ran"))).toBe(false);
      const base = dirname(r.prefix);
      if (kind === "file") {
        expect(readFileSync(path, "utf8")).toBe(foreignFileBody(shim, join(r.prefix, "foreign-ran")));
      } else if (kind === "npm-form") {
        const formVersion = setup.shims ?? "10";
        const formPreamble = testPreamble(base, join(r.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs"));
        const form = shim === "opum" ? NPM_SHIMS[formVersion].sh : shim === "opum.cmd" ? formPreamble + NPM_SHIMS[formVersion].cmd : NPM_SHIMS[formVersion].ps1;
        expect(readFileSync(path, "utf8")).toBe(form.replace(/@opum-ai([\\/])core/g, "@opum-ai$1other"));
      } else if (kind === "folder") {
        expect(lstatSync(path).isDirectory()).toBe(true);
        expect(readFileSync(join(path, "keep"), "utf8")).toBe("keep");
      } else {
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
        expect(readlinkSync(path)).toBe(relative(r.prefix, join(base, kind === "link" ? "elsewhere.cjs" : "missing-target")));
        if (kind === "link") {
          const linkVersion = setup.shims ?? "10";
          const linkPreamble = testPreamble(base, join(r.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs"));
          const linkBody = shim === "opum" ? NPM_SHIMS[linkVersion].sh : shim === "opum.cmd" ? linkPreamble + NPM_SHIMS[linkVersion].cmd : NPM_SHIMS[linkVersion].ps1;
          expect(readFileSync(join(base, "elsewhere.cjs"), "utf8")).toBe(linkBody);
        }
        else expect(existsSync(join(base, "missing-target"))).toBe(false);
      }
      // The other two command files are npm's own and stay as npm wrote them.
      const version = setup.shims ?? "10";
      const preamble = testPreamble(base, join(r.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs"));
      for (const other of SHIM_NAMES.filter((one) => one !== shim)) {
        const expected = other === "opum" ? NPM_SHIMS[version].sh : other === "opum.cmd" ? preamble + NPM_SHIMS[version].cmd : NPM_SHIMS[version].ps1;
        expect(readFileSync(join(r.prefix, other), "utf8")).toBe(expected);
      }
    });

    test("a file with the write test's old name stays", async () => {
      const first = "$null = [IO.Directory]::CreateDirectory($env:STUB_PREFIX); $kept = Join-Path $env:STUB_PREFIX (\".opum-write-test-\" + $PID); [IO.File]::WriteAllText($kept, 'stays');";
      const r = await run(exe, "--yes", {}, first);
      expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
      const kept = readdirSync(r.prefix).filter((name) => name.startsWith(".opum-write-test-"));
      expect(kept).toHaveLength(1);
      expect(readFileSync(join(r.prefix, kept[0]!), "utf8")).toBe("stays");
    });

    test("when five Bun temporary folder names are taken, it stops and leaves them byte for byte", async () => {
      const first =
        "$global:n = 0; function Get-Random { $global:n = $global:n + 1; $global:n }; " +
        "foreach ($i in 1..5) { $pre = Join-Path $env:TEMP ('opum-' + $PID + '-' + $i); $null = [IO.Directory]::CreateDirectory($pre); [IO.File]::WriteAllText((Join-Path $pre 'keep'), 'keep') };";
      const r = await run(exe, "--yes", { tools: ["node", "git", "bun"] }, first);
      expect(r.said).toEndWith("Bun could not install Opum Core.\nTo try again, run the same command.\n\nNothing was changed.");
      expect([r.end, r.installs, r.setups, r.unchanged]).toEqual([STOPPED, [], [], true]);
      const tmp = join(dirname(r.prefix), "tmp");
      const kept = readdirSync(tmp).filter((name) => name.startsWith("opum-"));
      expect(kept.map((name) => name.slice(name.lastIndexOf("-") + 1)).sort()).toEqual(["1", "2", "3", "4", "5"]);
      for (const name of kept) expect(readFileSync(join(tmp, name, "keep"), "utf8")).toBe("keep");
    });

    test("--dry-run installs nothing", () => {
      expect(got.dryNew!.said).toBe("Nothing is changed. The script would run:\n  npm.cmd install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\n  opum.cmd setup\nAfter Core is installed, opum.cmd setup --dry-run shows the rest.");
      expect([got.dryNew!.end, got.dryNew!.installs, got.dryNew!.setups, got.dryNew!.unchanged]).toEqual([OK, [], [], true]);
      expect([got.dryThere!.installs, got.dryThere!.setups]).toEqual([[], ["setup --dry-run"]]);
    });

    test("--dry-run leaves the write test out and writes nothing", () => {
      const r = got.dryReadOnly!;
      expect(r.said).toBe("Nothing is changed. The script would run:\n  npm.cmd install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\n  opum.cmd setup\nAfter Core is installed, opum.cmd setup --dry-run shows the rest.");
      expect([r.end, r.installs, r.setups, r.unchanged]).toEqual([OK, [], [], true]);
    });

    test("uses Bun when there is no npm, and another tool's Core that has setup", () => {
      expect(got.bunOnly!.said).toStartWith("Using Bun 11.0.0 at ");
      expect([got.bunOnly!.end, got.bunOnly!.installs, got.bunOnly!.setups]).toEqual([OK, ["bun add -g --ignore-scripts @opum-ai/core@1.0.3"], ["setup --yes"]]);
      expect(got.pnpmWithSetup!.said).toBe("Opum Core 1.0.2 is already installed.");
      expect([got.pnpmWithSetup!.end, got.pnpmWithSetup!.installs, got.pnpmWithSetup!.setups]).toEqual([OK, [], ["setup --yes"]]);
    });

    test("a Node.js that cannot be started is no Node.js, and the process ends with 1", async () => {
      const made = world({ tools: ["git", "npm"] });
      const bin = join(made.base, "stand ins");
      const file = join(bin, windows ? "node.exe" : "node");
      writeFileSync(file, "garbage");
      if (!windows) chmodSync(file, 0o755);
      const result = await shell(exe, `${RUN} --yes`, made.env);
      expect(result.code).toBe(1);
      expect(result.out).toContain(`${NO_NODE}\nGet it from https://nodejs.org/en/download\n${REOPEN}\n\nNothing was changed.`);
      expect(existsSync(made.env.STUB_LOG!)).toBe(false);
    });

    test("a node whose -p question fails is no Node.js, and the process ends with 1", async () => {
      const made = world({ env: { STUB_NO_ARCH: "1" } });
      const result = await shell(exe, `${RUN} --yes`, made.env);
      expect(result.code).toBe(1);
      expect(result.out).toContain(`${NO_NODE}\nGet it from https://nodejs.org/en/download\n${REOPEN}`);
      const calls = readFileSync(made.env.STUB_LOG!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls.some((c) => c.tool === "npm" && c.args[0] === "install")).toBe(false);
    });

    test("a session with strict mode installs, and reports a failing lookup as it always does", async () => {
      const first = "Set-StrictMode -Version Latest;";
      const pnpm = await run(exe, "--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm", env: { STUB_OPUM_HAS_SETUP: "1" } }, first);
      expect([pnpm.end, pnpm.installs, pnpm.setups]).toEqual([OK, [], ["setup --yes"]]);
      const bun = await run(exe, "--yes", { tools: ["node", "git", "bun"], env: { STUB_VIEW_EXIT: "1" } }, first);
      expect([bun.end, bun.setups]).toEqual([STOPPED, []]);
      expect(bun.said).toEndWith(`${COULD_NOT.replace("npm", "Bun")}\n${UNCHANGED}`);
    });

    test.skipIf(!windows)("leaves an entry that Windows refuses out of PATH, and installs", async () => {
      const r = await run(exe, "--yes", { path: ["C:\\a:C:\\b"] });
      expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
    });

    test.skipIf(!windows)("leaves C:\\Windows\\System32 out of PATH while npm and setup run", async () => {
      const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      const first = "Set-Location -LiteralPath (Join-Path $env:SystemRoot 'System32');";
      const r = await run(exe, "--yes", { path: [system32] }, first);
      expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
      const left = (path: string) => path.split(";").some((entry) => entry.toLowerCase() === system32.toLowerCase());
      const npm = r.calls.find((c) => c.tool === "npm" && c.args[0] === "install")!;
      expect(left(npm.path!)).toBe(false);
      expect(left(r.calls.find((c) => c.tool === "setup")!.env!.path)).toBe(false);
    });

    test("irm ... | iex leaves no variable of the script in the person's session", async () => {
      const made = world({});
      made.env.SCRIPT = windowCopy;
      const result = await shell(exe, `iex (Get-Content -Raw -LiteralPath $env:SCRIPT); Write-Output "@@ left=$((Test-Path variable:opumSetupArgs)) code=$global:LASTEXITCODE"`, made.env, made.cwd);
      expect(result.out.split("@@ ")[1]?.trim()).toBe("left=False code=0");
      expect(readFileSync(made.env.STUB_LOG!, "utf8")).toContain('"tool":"setup"');
    });

    test("-File install.ps1 installs, and a failure there ends the process with 1", async () => {
      const byFile = (made: ReturnType<typeof world>) =>
        new Promise<{ code: number | null; out: string; errors: string }>((resolve, reject) => {
          const child = spawn(exe, ["-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass", "-File", script, "--yes"], { env: made.env, cwd: made.cwd, stdio: ["pipe", "pipe", "pipe"], timeout: 85_000, killSignal: "SIGKILL" });
          running.add(child.pid!);
          child.on("exit", () => running.delete(child.pid!));
          let out = "";
          child.stdout.on("data", (d) => (out += d));
          let errors = "";
          child.stderr.on("data", (d) => (errors += d));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, out: out.replace(/\r/g, ""), errors }));
          child.stdin.end();
        });
      const ok = world({});
      const fine = await byFile(ok);
      expect(fine.code).toBe(0);
      expect(readFileSync(ok.env.STUB_LOG!, "utf8")).toContain('"tool":"setup"');
      const bad = world({ tools: ["git", "npm"] });
      const bin = join(bad.base, "stand ins");
      const file = join(bin, windows ? "node.exe" : "node");
      writeFileSync(file, "garbage");
      if (!windows) chmodSync(file, 0o755);
      const broken = await byFile(bad);
      expect(broken.code).toBe(1);
      expect(broken.out).toContain(NO_NODE);
    });

    test("says the install was stopped when npm ends at once on Ctrl-C", async () => {
      const r = await run(exe, "--yes", { env: { STUB_INSTALL_FAILS: "130" } });
      expect(r.said).toContain("The install was stopped. If Opum Core does not start, run the same command again.\n");
      expect([r.end, r.setups]).toEqual([STOPPED, []]);
    });

    test("asks Bun for its command folder again after the first install", async () => {
      const r = await run(exe, "--yes", { tools: ["node", "git", "bun"], env: { BUN_INSTALL: "<home>/prefix", STUB_BIN_DIR: "<home>/own-bin", STUB_BUN_EMPTY_FIRST: "1" } });
      expect([r.end, r.installs, r.setups]).toEqual([OK, ["bun add -g --ignore-scripts @opum-ai/core@1.0.3"], ["setup --yes"]]);
      expect(r.calls.filter((c) => c.tool === "bun" && c.args[0] === "pm" && c.args[1] === "bin").length).toBe(2);
    });
  });
});

// Where a text names a command a person types, this file's differ from install.sh's:
// opum.cmd for npm, pnpm and Yarn, whose opum.ps1 Windows PowerShell 5.1 refuses with
// its default policy, and plain opum for Bun and Volta, which put an opum.exe there.
const NO_OPUM = (add: string) => new RegExp(`^The command of Opum Core does not answer:\\n  .*opum(\\.cmd)?\\nInstall Core again with:\\n  ${add.replace(/\./g, "\\.")} @opum-ai/core@1\\.0\\.3\\nThen run this script again\\.\\n\\nNothing was changed\\.$`);
const OTHER = (tool: string, add: string) => `Opum Core 1.0.2 is here already, installed with ${tool}. Update it with the same tool:\n  ${add} @opum-ai/core@1.0.3\nThen run:\n  ${typedName("opum")} setup\n\nNothing was changed.`;
const GONE = "The folder you are in no longer exists.\nRun the command again from another folder, for example your home folder.\n\nNothing was changed.";
const PLAIN = ["node", "git", "npm"];

/** Another tool's opum, where that tool can't say that it is its own. */
const unsaid: [string, World, string][] = [
  ["pnpm's, without pnpm on PATH, under PNPM_HOME", { owner: "pn/bin", env: { PNPM_HOME: "<home>/pn" } }, OTHER("pnpm", "pnpm add -g")],
  ["pnpm's in its usual folder", { owner: "local/pnpm", env: { LOCALAPPDATA: "<home>/local" } }, OTHER("pnpm", "pnpm add -g")],
  ["pnpm's, whose bin -g fails", { tools: [...PLAIN, "pnpm"], owner: "pn", env: { PNPM_HOME: "<home>/pn", STUB_TOOL_FAILS: "1" } }, OTHER("pnpm", `${typedName("pnpm")} add -g`)],
  ["pnpm's, known by what its file starts", { owner: "elsewhere", written: "node C:\\x\\store\\v10\\links\\opum.cjs" }, OTHER("pnpm", "pnpm add -g")],
  ["Yarn's, without yarn on PATH", { owner: ".yarn/bin" }, OTHER("yarn", "yarn global add")],
];
const silentOwners: [string, World, string][] = [
  ["gives no answer to setup --help", { tools: [...PLAIN, "pnpm"], owner: "pnpm", env: { STUB_OPUM_HANGS: "--help" } }, `${typedName("pnpm")} add -g`],
  ["answers no version", { tools: [...PLAIN, "yarn"], owner: "yarn", env: { STUB_OPUM_VERSION: "<html>" } }, `${typedName("yarn")} global add`],
];
const ROOT_FIRST = "Set-Location -LiteralPath ([IO.Path]::GetPathRoot($env:STUB_PREFIX));";
const GONE_FIRST = "$gone = Join-Path $env:TEMP 'gone'; $null = [IO.Directory]::CreateDirectory($gone); Set-Location -LiteralPath $gone; [IO.Directory]::Delete($gone);";
const noHome = ["", "nowhere", "~", "a/b", "<unset>"];
const bunOnly = ["node", "git", "bun"];

describe.skipIf(!enabled)("install.ps1, beside install.sh", () => {
  describe.each(shells)("%s", (exe) => {
    const got: Record<string, Result> = {};
    const jobs: [string, string, World, string?][] = [
      ...unsaid.map(([name, setup]): [string, string, World] => [name, "--yes", setup]),
      ...silentOwners.map(([name, setup]): [string, string, World] => [name, "--yes", setup]),
      ...noHome.map((value): [string, string, World] => [`home ${value}`, "--yes", { env: { HOME: value, USERPROFILE: value }, start: "work" }]),
      ["drive root", "--yes", {}, ROOT_FIRST],
      ["gone folder", "--yes", {}, GONE_FIRST],
      ["exits 1", "--yes", { installed: "1.0.3", command: "exit1" }],
      ["rubbish", "--yes", { installed: "1.0.3", command: "rubbish" }],
      ["holds", "--yes; Write-Host ('ms=' + $clock.ElapsedMilliseconds)", { installed: "1.0.3", command: "holds" }, "$clock = [Diagnostics.Stopwatch]::StartNew();"],
      ["bun dry run", "--dry-run", { tools: bunOnly, installed: "1.0.3", broken: true }],
      ["bun no entry", "--yes", { tools: bunOnly, env: { STUB_NO_ENTRY: "1" } }],
      ["bun silent", "--yes", { tools: bunOnly, env: { STUB_COMMAND: "silent" } }],
      ["bun lookup once", "--yes", { tools: bunOnly, env: { STUB_VIEW_FAILS_ONCE: "1" } }],
      ["npm says nothing", "--yes", { env: { STUB_INSTALL_FAILS: "3", STUB_LOGLEVEL: "silent" } }],
      ["commands folder", "--yes", { readOnly: "commands" }],
    ];
    beforeAll(async () => {
      for (let i = 0; i < jobs.length; i += 4)
        await Promise.all(jobs.slice(i, i + 4).map(async ([name, options, setup, first]) => void (got[name] = await run(exe, options, setup, first))));
    }, 600_000);

    test.each(unsaid.map(([name, , text]) => [name, text] as const))("stops for an opum that is %s", (name, text) => {
      expect([got[name]!.said, got[name]!.end, got[name]!.installs]).toEqual([text, STOPPED, []]);
    });

    test.each(silentOwners.map(([name, , add]) => [name, add] as const))("stops for another tool's opum that %s", (name, add) => {
      expect(got[name]!.said).toMatch(NO_OPUM(add));
      expect([got[name]!.end, got[name]!.installs, got[name]!.setups]).toEqual([STOPPED, [], []]);
    });

    test("an opum in Bun's command folder without its package is not Bun's: npm installs and it stays byte for byte", async () => {
      const first = "$null = [IO.Directory]::CreateDirectory((Join-Path $env:STUB_PREFIX 'bin')); [IO.File]::WriteAllText((Join-Path $env:STUB_PREFIX 'bin/opum.cmd'), 'foreign command');";
      const r = await run(exe, "--yes", { tools: ["node", "git", "npm", "bun"] }, first);
      expect([r.end, r.installs, r.setups]).toEqual([OK, ["npm install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3"], ["setup --yes"]]);
      expect(r.calls.filter((c) => c.tool === "bun")).toEqual([]);
      expect(readFileSync(join(r.prefix, "bin", "opum.cmd"), "utf8")).toBe("foreign command");
    });

    test("a foreign opum in Bun's command folder stops the Bun install before anything changes", async () => {
      const first = "$null = [IO.Directory]::CreateDirectory((Join-Path $env:STUB_PREFIX 'bin')); [IO.File]::WriteAllText((Join-Path $env:STUB_PREFIX 'bin/opum.cmd'), 'foreign command');";
      const r = await run(exe, "--yes", { tools: ["node", "git", "bun"] }, first);
      expect(r.said).toBe(`Another program named opum is already there:\n  ${join(r.prefix, "bin", "opum.cmd")}\nOpum Core can't be installed beside it with Bun.\n\nNothing was changed.`);
      expect([r.end, r.installs, r.setups]).toEqual([STOPPED, [], []]);
      expect(readFileSync(join(r.prefix, "bin", "opum.cmd"), "utf8")).toBe("foreign command");
    });

    test("an opum in Bun's usual folder without the bun command is never started, and npm installs", async () => {
      const r = await run(exe, "--yes", { owner: ".bun/bin", written: "foreign opum" });
      expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
      expect(r.calls.filter((c) => c.tool === "opum")).toEqual([]);
      expect(readFileSync(join(dirname(r.prefix), ".bun", "bin", windows ? "opum.cmd" : "opum"), "utf8")).toContain("foreign opum");
    });

    test("an opum in Bun's folder that would hang on --version is never started: npm installs", async () => {
      const r = await run(exe, "--yes", { owner: ".bun/bin", env: { STUB_OPUM_HANGS: "--version" } });
      expect([r.end, r.installs.length, r.setups]).toEqual([OK, 1, ["setup --yes"]]);
    });

    test.each(noHome)("installs with the home folder '%s'", (value) => {
      const result = got[`home ${value}`]!;
      expect([result.end, result.installs.length, result.setups]).toEqual([OK, 1, ["setup --yes"]]);
    });

    test("installs from the root of a drive, and stops in a folder that is gone", () => {
      expect([got["drive root"]!.end, got["drive root"]!.installs.length]).toEqual([OK, 1]);
      expect([got["gone folder"]!.said, got["gone folder"]!.end, got["gone folder"]!.calls]).toEqual([GONE, STOPPED, []]);
    });

    test("takes no command that exits 1 or answers no version for an installed Core", () => {
      for (const name of ["exits 1", "rubbish"]) expect([name, got[name]!.end, got[name]!.installs.length]).toEqual([name, OK, 1]);
    });

    test("takes the answer of a command that leaves its output open, without waiting for it", () => {
      expect([got.holds!.end, got.holds!.installs]).toEqual([OK, []]);
      expect(Number(/ms=([0-9]+)/.exec(got.holds!.said)![1])).toBeLessThan(35_000);
    });

    test("prints Bun's repair command with --force", () => {
      for (const name of ["bun no entry", "bun silent"]) expect(got[name]!.said).toContain("bun add -g --force --ignore-scripts @opum-ai/core@1.0.3");
    });

    test("a dry run with a broken Bun Core stops with the repair command", () => {
      const r = got["bun dry run"]!;
      expect([r.end, r.installs, r.setups]).toEqual([STOPPED, [], []]);
      expect(r.said).toContain("Opum Core is installed, but it doesn't start.");
      expect(r.said).toContain("bun add -g --force --ignore-scripts @opum-ai/core@1.0.3");
    });

    test("asks Bun for the version once more, and points at no message npm did not give", () => {
      expect([got["bun lookup once"]!.end, got["bun lookup once"]!.installs.length]).toEqual([OK, 1]);
      expect(got["npm says nothing"]!.said).toEndWith("npm could not install Opum Core.\nTo try again, run the same command.");
    });

    test("stops where only the folder of the commands can't be written to", () => {
      expect(got["commands folder"]!.said).toContain("npm can't write to its global folder:");
      expect([got["commands folder"]!.end, got["commands folder"]!.installs]).toEqual([STOPPED, []]);
    });

    // The website shows these lines, so they run as printed, with the real npm.
    test.skipIf(!windows)("the three printed lines give npm a folder of its own", async () => {
      const home = join(world({}).base, "Jos\u00e9 O'Brien");
      mkdirSync(home, { recursive: true });
      const printed = (await run(exe, "--yes", { readOnly: true })).said.split("\n");
      const from = printed.findIndex((line) => line.startsWith("  mkdir "));
      const lines = printed.slice(from, from + 3).map((line) => line.trim());
      expect(lines.map((line) => line.split(" ")[0])).toEqual(["mkdir", "npm.cmd", "$env:Path"]);
      const system = process.env.SystemRoot ?? "C:\\Windows";
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|npm_config_.*)$/i.test(key))) as Record<string, string>;
      Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        HOMEDRIVE: parse(home).root.replace(/\\$/, ""),
        HOMEPATH: home.slice(parse(home).root.length - 1),
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        npm_config_userconfig: join(home, ".npmrc"),
        PATH: [dirname(Bun.which("node")!), join(system, "System32"), system].join(";"),
      });
      // Nothing is changed unless both the shell's home and npm's settings are the made-up ones.
      const guard = "if ($HOME -ne $env:USERPROFILE) { throw \"HOME is $HOME\" }; $settings = \"$(& npm.cmd config get userconfig)\".Trim(); Write-Output \"npm $((Get-Command npm.cmd).Source), settings $settings\"; if (-not $settings.StartsWith($env:USERPROFILE)) { throw \"settings are $settings\" }";
      const result = await shell(exe, `$ErrorActionPreference = 'Stop'; ${guard}; ${lines.join("; ")}; Write-Output "@@ $("$(& npm.cmd root -g)".Trim())"`, env, home);
      console.log(result.out.split("@@ ")[0], result.errors.slice(-600));
      expect(result.out.split("@@ ")[1]?.trim()).toBe(join(home, "npm-global", "node_modules"));
    }, 90_000);
  });
});
