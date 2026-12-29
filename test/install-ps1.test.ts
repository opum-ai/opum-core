/**
 * OCORE-84: install/install.ps1. The behaviour tests run with OPUM_INSTALL_PS1=1
 * (the Windows job sets it: Windows PowerShell 5.1 and PowerShell 7; elsewhere
 * pwsh 7). PATH holds only stand-ins for node, git, npm, bun, winget and opum,
 * which record their calls, so no real npm or Core is reached.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";

const script = join(__dirname, "..", "install", "install.ps1");
const source = readFileSync(script, "utf8");
const enabled = process.env.OPUM_INSTALL_PS1 === "1";
const windows = process.platform === "win32";
const shells = windows
  ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), Bun.which("pwsh") ?? "pwsh-is-missing"]
  : [Bun.which("pwsh") ?? "pwsh-is-missing"];

test("install.ps1 is ASCII, has no byte-order mark and no carriage return", () => {
  const odd = (bytes: Buffer) => [...bytes].filter((b) => b > 126 || (b < 32 && b !== 10));
  expect(source.length).toBeGreaterThan(1000);
  expect(odd(readFileSync(script))).toEqual([]);
  expect(odd(Buffer.from("\ufeffa\r\n"))).toEqual([0xef, 0xbb, 0xbf, 13]);
});

test("install.ps1 asks for no elevation, changes no profile or setting, removes only its probe and calls no web address", () => {
  const refused = [/\bsudo\b|RunAs|Start-Process|\$PROFILE|SetEnvironmentVariable|\bsetx\b|Set-ExecutionPolicy|Set-ItemProperty|HKCU:|HKLM:/i, /Remove-Item|\bdel\b|\brm\b|Set-Content|Add-Content|Out-File/i, /Invoke-WebRequest|Invoke-RestMethod|WebClient|HttpClient/i];
  expect(refused.filter((rule) => rule.test(source))).toEqual([]);
  expect(["Start-Process x -Verb RunAs", "Remove-Item x", "Invoke-WebRequest x"].map((bad, i) => refused[i]!.test(bad))).toEqual([true, true, true]);
  // Both streams decide whether a person is there; only the global exit code is read.
  expect(source).toContain("$redirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected\n");
  expect(source.match(/::Delete\([^)]*\)/g)).toEqual(["::Delete($probe)"]);
});

const STUB = `
const fs = require("node:fs"), path = require("node:path");
const [tool, ...args] = process.argv.slice(2), env = process.env;
const core = 'require("node:fs").appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: "setup", args: process.argv.slice(2), env: { path: process.env.PATH || process.env.Path, cwd: process.env.NoDefaultCurrentDirectoryInExePath } }) + "\\\\n"); process.exit(Number(process.env.STUB_SETUP_EXIT || 0));';
const log = (entry) => fs.appendFileSync(env.STUB_LOG, JSON.stringify(entry) + "\\n");
const out = (text) => process.stdout.write(text + "\\n");
log({ tool, args, cwd: process.cwd() });
if (tool === "node") {
  if (args[0] === "--version") out("v" + (env.STUB_NODE_VERSION || "22.1.0"));
  else if (args[0] === "-p") out(env.STUB_ARCH || "x64");
  else { process.argv = [process.argv[0], ...args]; require(args[0]); }
} else if (tool === "npm" || tool === "bun") {
  process.stderr.write("warning from the stand-in\\n");
  const root = tool === "npm" ? path.join(env.STUB_PREFIX, "node_modules") : path.join(env.STUB_PREFIX, "install", "global", "node_modules");
  if (args[0] === "--version") out("11.0.0");
  else if (args[0] === "root") out(env.STUB_ROOT ?? root);
  else if (args[0] === "pm") out(path.join(env.STUB_PREFIX, "bin"));
  else if (args[0] === "view" || args[0] === "info") { out(env.STUB_LATEST || "1.0.3"); process.exitCode = Number(env.STUB_VIEW_EXIT || 0); }
  else if (env.STUB_INSTALL_FAILS) process.exit(1);
  else {
    const at = path.join(root, "@opum-ai", "core");
    fs.mkdirSync(path.join(at, "bin"), { recursive: true });
    fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ version: args.at(-1).split("@").at(-1) }));
    if (!env.STUB_NO_ENTRY) fs.writeFileSync(path.join(at, "bin", "opum.cjs"), core);
  }
} else if (tool === "pnpm" || tool === "yarn" || tool === "bun-owner") {
  out(env.STUB_TOOL_BIN);
} else if (tool === "opum") {
  if (args[0] === "--version") out("1.0.2");
  else if (args[0] === "--help") out("Usage: opum\\n  add <name>" + (env.STUB_OPUM_HAS_SETUP ? "\\n  setup    Install products" : ""));
}
`;

const made: string[] = [];
const locked: string[] = [];
const icacls = (...args: string[]) => {
  const tool = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  if (spawnSync(tool, args).status !== 0) throw new Error(`icacls ${args.join(" ")} failed`);
};
afterAll(() => {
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
  /** npm's folder refuses new files. */
  readOnly?: boolean;
}

function world({ tools = ["node", "git", "npm"], env = {}, installed, owner, readOnly, at = "prefix", start = "", repo, name = "", path = [], probe }: World) {
  // By its real name, as the script compares the start folder with npm's folder by name.
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), `opum ps1 ${name}`));
  made.push(base);
  const bin = join(base, "stand ins");
  const other = join(base, owner ?? "none");
  mkdirSync(bin);
  mkdirSync(other, { recursive: true });
  writeFileSync(join(base, "stub.cjs"), STUB);
  const add = (dir: string, tool: string) => {
    // Found from the file's own folder, as cmd.exe reads a .cmd file in the console's code page.
    const run = `"${process.execPath}" ${windows ? '"%~dp0..\\stub.cjs"' : '"${0%/*}/../stub.cjs"'} ${tool}`;
    // npm is looked up as npm.cmd on every system.
    const file = join(dir, tool === "npm" ? "npm.cmd" : windows ? `${tool}.cmd` : tool);
    writeFileSync(file, windows ? `@${run} %*\r\n` : `#!/bin/sh\nexec ${run} "$@"\n`);
    chmodSync(file, 0o755);
  };
  for (const tool of tools) add(bin, tool);
  if (owner) add(other, "opum");
  if (probe) {
    writeFileSync(join(base, "opum-probe.cmd"), '@echo ran> "%~dp0probed"\r\n');
    const shim = join(other, "opum.cmd");
    writeFileSync(shim, `@call opum-probe 2>nul\r\n${readFileSync(shim, "utf8")}`);
  }
  // A folder below the home that PATH names, with its own node.
  for (const folder of path.filter((entry) => entry.startsWith("project"))) {
    mkdirSync(join(base, folder), { recursive: true });
    add(join(base, folder), "node");
    const file = join(base, folder, windows ? "node.cmd" : "node");
    writeFileSync(file, readFileSync(file, "utf8").replace(" node ", " project-node ").replace('/../stub.cjs', '/../../stub.cjs').replace("..\\stub.cjs", "..\\..\\stub.cjs"));
  }
  const prefix = join(base, at);
  const cwd = join(base, start);
  mkdirSync(cwd, { recursive: true });
  if (repo) mkdirSync(join(base, repo, ".git"), { recursive: true });
  if (readOnly) {
    mkdirSync(prefix);
    // S-1-1-0 is everyone; WD and AD are "add a file" and "add a folder".
    if (windows) icacls(prefix, "/deny", "*S-1-1-0:(WD,AD)");
    else chmodSync(prefix, 0o555);
    locked.push(prefix);
  }
  if (installed) {
    const core = join(prefix, "node_modules", "@opum-ai", "core");
    mkdirSync(join(core, "bin"), { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ version: installed }));
    writeFileSync(join(core, "bin", "opum.cjs"), 'require("node:fs").appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: "setup", args: process.argv.slice(2) }) + "\\n");');
  }
  // The machine's own variables stay, as PowerShell keeps its module cache in one of
  // their folders. PATH and the home folder are replaced.
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|nodefaultcurrentdirectoryinexepath|opum_version|npm_config_.*|bun_install.*|stub_.*)$/i.test(key)));
  return {
    base,
    prefix,
    cwd,
    env: {
      ...system,
      PATH: [...path.map((entry) => (entry.startsWith("project") ? join(base, entry) : entry)), owner ? other : "", bin].filter(Boolean).join(windows ? ";" : ":"),
      HOME: base,
      USERPROFILE: base,
      STUB_LOG: join(base, "calls"),
      STUB_PREFIX: prefix,
      STUB_TOOL_BIN: other,
      SCRIPT: script,
      ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.replace("<home>", base)])),
    } as Record<string, string>,
  };
}

function shell(exe: string, command: string, env: Record<string, string>, cwd = env.HOME) {
  return new Promise<{ code: number | null; out: string; errors: string }>((resolve, reject) => {
    const child = spawn(exe, ["-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass", "-Command", command], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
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
async function run(exe: string, options: string, setup: World = {}, first = "", file = script) {
  const made = world(setup);
  const tree = () => (existsSync(made.prefix) ? readdirSync(made.prefix, { recursive: true }).map(String).sort() : []);
  const before = tree();
  made.env.SCRIPT = file;
  const command = `${first} $was = (Get-Location).Path; $path = $env:PATH; $threw = $false; $why = ''; try { ${RUN} ${options} } catch { $threw = $true; $why = "$_" }; $moved = (Get-Location).Path -ne $was -or $env:PATH -ne $path -or $env:NoDefaultCurrentDirectoryInExePath; Write-Output "@@ code=$global:LASTEXITCODE threw=$threw moved=$([bool]$moved) $why"`;
  const result = await shell(exe, command, made.env, made.cwd);
  const [said = "", rest = ""] = result.out.split("@@ ");
  const [, end = "", why = ""] = /^(code=\S* threw=\S+ moved=\S+) ?([^]*)$/.exec(rest.trim()) ?? [];
  const calls: { tool: string; args: string[]; cwd?: string; env?: { path: string; cwd?: string } }[] = existsSync(made.env.STUB_LOG!)
    ? readFileSync(made.env.STUB_LOG!, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return {
    said: said.trim(),
    // A run that printed no last line says what PowerShell itself reported.
    end: end || `exit ${result.code}: ${result.errors.slice(-600)}`,
    why,
    calls,
    installs: calls.filter((c) => (c.tool === "npm" && c.args[0] === "install") || (c.tool === "bun" && c.args[0] === "add")).map((c) => `${c.tool} ${c.args.join(" ")}`),
    setups: calls.filter((c) => c.tool === "setup" || (c.tool === "opum" && c.args[0] === "setup")).map((c) => c.args.join(" ")),
    unchanged: JSON.stringify(tree()) === JSON.stringify(before),
    prefix: made.prefix,
  };
}

const OK = "code=0 threw=False moved=False";
const STOPPED = "code=1 threw=True moved=False";
const REOPEN = "Then open a new terminal and run the Opum command again.";
const NO_NODE = "Opum needs Node.js 22 or newer, and this computer has no Node.js.";
const BAD_VERSION = (v: string) => `OPUM_VERSION must be a full version from 1.0.3 on, such as 1.0.3. It is "${v}".`;

const HIDDEN = (what: string) => `${what} is only found inside the folder you are in:\n  @FOLDER@\nRun the command again from another folder, for example your home folder.`;
const NO_FOLDER = "npm did not name its global folder.\nRun npm.cmd root -g to see why, then run the Opum command again.";
const NO_ANSWER = "npm could not install Opum Core. The message above says why.\nTo try again, run the same command.";
const inProject = (prefix: string) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\nnpm's global folder lies inside the project folder you are in:\n  ${join(prefix, "node_modules")}\nRun the command again from another folder, for example your home folder.`;

/** Each stop of the plan, section 2.2: what is printed, before "Nothing was changed." */
const stops: [string, string, World, (prefix: string) => string][] = [
  ["a version that is a word", "--yes", { env: { OPUM_VERSION: "latest" } }, () => BAD_VERSION("latest")],
  ["a version below 1.0.3", "--yes", { env: { OPUM_VERSION: "1.0.2" } }, () => BAD_VERSION("1.0.2")],
  ["a looked-up version that is no number", "--yes", { env: { STUB_LATEST: "1.0.3 other" } }, () => "npm could not install Opum Core. The message above says why.\nTo try again, run the same command."],
  ["a looked-up version with digits outside ASCII", "--yes", { env: { STUB_LATEST: "1.0.\uff13" } }, () => NO_ANSWER],
  ["a lookup that fails though it prints a number", "--yes", { env: { STUB_VIEW_EXIT: "1" } }, () => NO_ANSWER],
  ["an npm that names no folder", "--yes", { env: { STUB_ROOT: "" } }, () => NO_FOLDER],
  ["an npm that names no full path", "--yes", { env: { STUB_ROOT: "global" } }, () => NO_FOLDER],
  ["a Node.js that lies in the project", "--yes", { tools: ["git", "npm"], path: ["project/bin"], start: "project" }, () => HIDDEN("Node.js")],
  ["no Node.js, with winget", "--yes", { tools: ["git", "npm", "winget"] }, () => `${NO_NODE}\nInstall it with:\n  winget install OpenJS.NodeJS.LTS\n${REOPEN}`],
  ["no Node.js, without winget", "--yes", { tools: ["git", "npm"] }, () => `${NO_NODE}\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["an old Node.js", "--yes", { env: { STUB_NODE_VERSION: "20.20.2" } }, () => `Opum needs Node.js 22 or newer. This computer has 20.20.2.\nGet it from https://nodejs.org/en/download\n${REOPEN}`],
  ["no Git, with winget", "--yes", { tools: ["node", "npm", "winget"] }, () => `Opum needs Git, and this computer has no Git.\nInstall it with:\n  winget install Git.Git\n${REOPEN}`],
  ["no Git, without winget", "--yes", { tools: ["node", "npm"] }, () => `Opum needs Git, and this computer has no Git.\nGet it from https://git-scm.com/downloads\n${REOPEN}`],
  ["no npm and no Bun", "--yes", { tools: ["node", "git"] }, () => "Opum needs npm, and this computer has no npm.\nIt normally comes with Node.js. Get both from https://nodejs.org/en/download"],
  ["another processor", "--yes", { env: { STUB_ARCH: "ia32" } }, () => "Opum runs on x64 and arm64 processors. This Node.js is built for ia32."],
  ["no terminal and no --yes", "--products tasks", {}, () => "There is no terminal here to ask questions. To install Opum without questions, run:\n  & ([scriptblock]::Create((irm https://opum.ai/install.ps1))) --yes\nThis installs Core, Tasks and Context, and Tracker if Bun is there."],
  ["a folder npm cannot write to", "--yes", { readOnly: true }, (prefix) => `Using npm 11.0.0 at @NPM@\nIts global folder is ${join(prefix, "node_modules")}\nnpm can't write to its global folder:\n  ${join(prefix, "node_modules")}\nGive npm a folder of your own:\n  mkdir "$HOME\\npm-global"\n  npm.cmd config set prefix "$HOME\\npm-global"\n  $env:Path = "$HOME\\npm-global;$env:Path"\nAdd that folder to Path in the Windows settings too, so that it stays.\nOr install Node.js with a version manager such as nvm or fnm.\nThen run the Opum command again.`],
  ["a start in a repository that holds npm's folder", "--yes", { at: "project/npm", start: "project/sub", repo: "project" }, (prefix) => inProject(prefix)],
  ["a start in a folder that holds npm's folder", "--yes", { at: "plain/npm", start: "plain" }, (prefix) => inProject(prefix)],
  ["a pnpm Core without setup", "--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm" }, () => "Opum Core 1.0.2 is here already, installed with pnpm. Update it with the same tool:\n  pnpm add -g @opum-ai/core@1.0.3\nThen run:\n  opum setup"],
];

/** Every other case: the options and the world it runs in. */
const cases: Record<string, [string, World]> = {
  fresh: ["--yes --products tasks,context", {}],
  fromHome: ["--yes", { at: "AppData/Roaming/npm" }],
  noEntry: ["--yes", { env: { STUB_NO_ENTRY: "1" } }],
  projectPath: ["--yes", { path: ["project/bin", "."], start: "project" }],
  yarnOwner: ["--yes", { tools: ["node", "git", "npm", "yarn"], owner: "global bin" }],
  pnpmOwner: ["--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "another place" }],
  voltaOwner: ["--yes", { owner: "vh/bin", env: { VOLTA_HOME: "<home>/vh" } }],
  userNamedVolta: ["--yes", { owner: "volta/yarn/pnpm" }],
  bunOwner: ["--yes", { tools: ["node", "git", "npm", "bun"], owner: "prefix/bin" }],
  bunGlobalDir: ["--yes", { tools: ["node", "git", "bun"], env: { BUN_INSTALL_GLOBAL_DIR: "<home>/own" } }],
  bunReadOnly: ["--yes", { tools: ["node", "git", "bun"], readOnly: true, env: { BUN_INSTALL_GLOBAL_DIR: "<home>/prefix" } }],
  already: ["--yes", { installed: "1.0.3" }],
  replacing: ["--yes", { installed: "1.0.2" }],
  pinned: ["--yes", { env: { OPUM_VERSION: "1.0.4" } }],
  setupFails: ["--yes", { env: { STUB_SETUP_EXIT: "7" } }],
  installFails: ["--yes", { env: { STUB_INSTALL_FAILS: "1" } }],
  dryNew: ["--dry-run", {}],
  dryThere: ["--dry-run", { installed: "1.0.3" }],
  bunOnly: ["--yes", { tools: ["node", "git", "bun"] }],
  pnpmWithSetup: ["--yes", { tools: ["node", "git", "npm", "pnpm"], owner: "pnpm", env: { STUB_OPUM_HAS_SETUP: "1" } }],
};

type Result = Awaited<ReturnType<typeof run>>;

/** In one process: run every prefix of the text that parses, and list the ones that reached a stand-in. */
const CUTS = `
$text = [IO.File]::ReadAllText($env:SCRIPT)
$ran = @()
$parsed = 0
for ($n = [Math]::Max(1, $text.Length - [int]$env:CUT_LAST); $n -le $text.Length; $n++) {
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

async function cuts(exe: string, text: string, last = text.length) {
  const made = world({ installed: "1.0.3" });
  const file = join(made.base, "cut.ps1");
  writeFileSync(file, text);
  writeFileSync(join(made.base, "driver.ps1"), CUTS);
  const result = await shell(exe, `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${join(made.base, "driver.ps1")}')))`, { ...made.env, SCRIPT: file, CUT_LAST: String(last - 1) });
  const [parsed, ...ran] = (result.out.split("@@ ")[1] ?? "").trim().split(" ");
  return { parsed: Number(parsed), ran };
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

  // The real node, Git and npm of a Windows machine; a dry run writes nothing.
  test.skipIf(!windows)("reads the real tools of a Windows machine in a dry run", async () => {
    for (const exe of shells) {
      const empty = world({}).base;
      const env = { ...(process.env as Record<string, string>), npm_config_prefix: join(empty, "prefix"), SCRIPT: script };
      const result = await shell(exe, `${RUN} --dry-run`, env);
      expect(result.out).toMatch(/Nothing is changed\. The script would run:\n  npm\.cmd install -g --ignore-scripts @opum-ai\/core@\d+\.\d+\.\d+\n/);
      expect(result.code).toBe(0);
      expect(existsSync(join(empty, "prefix", "node_modules", "@opum-ai"))).toBe(false);
    }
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
    const shadowed: Record<string, { code: number | null; out: string }> = {};
    let windowStop: Result;
    let windowSetup: Result;
    const foreign: Result[] = [];
    // PowerShell 7 can start no program once it has let go of its console; see the control below.
    const consoleless = !windows || exe.toLowerCase().endsWith("powershell.exe");

    beforeAll(async () => {
      const jobs: (() => Promise<void>)[] = [
        async () => void (whole = await cuts(exe, source)),
        async () => void (control = await cuts(exe, oldForm, 300)),
        ...Object.entries(cases).map(([name, [options, setup]]) => async () => void (got[name] = await run(exe, options, setup))),
        ...stops.map(([, options, setup], i) => async () => void (stopped[i] = await run(exe, options, setup))),
        // The real exit code of powershell -Command, without the catching run() does.
        async () => void (failedCode = (await shell(exe, `${RUN} --yes`, world({ env: { STUB_SETUP_EXIT: "7" } }).env)).code),
        async () => void (fineCode = (await shell(exe, `${RUN} --yes`, world({}).env)).code),
        // A caller's own $LASTEXITCODE must not hide a failure.
        ...["STUB_INSTALL_FAILS", "STUB_SETUP_EXIT"].map((failure) => async () => {
          const made = world({ env: { [failure]: "1" } });
          shadowed[failure] = await shell(exe, `& { $LASTEXITCODE = 0; ${RUN} --yes }`, made.env);
        }),
        // As in a person's window: the copy takes it that nothing is redirected.
        async () => void (windowStop = await run(exe, "", { env: { STUB_ARCH: "ia32" } }, "", windowCopy)),
        async () => void (windowSetup = await run(exe, "", { env: { STUB_SETUP_EXIT: "7" } }, "", windowCopy)),
        // A home with letters outside ASCII, on an old code page; once without a console.
        ...[437, 850].flatMap((page) =>
          ["npm", "bun"].map((tool) => async () =>
            void foreign.push(await run(exe, "--yes", { name: "Jos\u00e9 \u00dc ", tools: ["node", "git", tool] }, `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(${page});`)),
          ),
        ),
        ...(consoleless ? [async () => void foreign.push(await run(exe, "--yes", { name: "Jos\u00e9 " }, windows ? NO_CONSOLE : ""))] : []),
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
      const said = result.said.replace(/(Using npm \S+ at ).*npm\.cmd/, "$1@NPM@").replace(/(folder you are in:\n  ).*[\\/]bin\n/, "$1@FOLDER@\n");
      expect(said).toBe(`${stops[i]![3](result.prefix)}\n\nNothing was changed.`);
      expect([result.end, result.installs, result.setups, result.unchanged]).toEqual([STOPPED, [], [], true]);
    });

    test("installs the newest Core by its number and hands the options to setup", () => {
      const r = got.fresh!;
      expect(r.said).toMatch(/^Using npm 11\.0\.0 at .*npm\.cmd\nIts global folder is .*node_modules\nInstalling Opum Core 1\.0\.3 \.\.\.$/);
      expect([r.end, r.installs, r.setups]).toEqual([OK, ["npm install -g --ignore-scripts @opum-ai/core@1.0.3"], ["setup --yes --products tasks,context"]]);
      // npm starts at the root of the drive, where no project's settings lie.
      const npm = r.calls.filter((c) => c.tool === "npm").map((c) => c.cwd);
      expect(new Set(npm)).toEqual(new Set([parse(dirname(r.prefix)).root]));
    });

    test("installs from a start in home, with npm's folder in AppData/Roaming/npm below it", () => {
      expect([got.fromHome!.end, got.fromHome!.installs, got.fromHome!.setups]).toEqual([OK, ["npm install -g --ignore-scripts @opum-ai/core@1.0.3"], ["setup --yes"]]);
    });

    test("says which file is missing after an install, and starts no other opum", () => {
      const r = got.noEntry!;
      expect(r.said).toEndWith(`This file of Opum Core is missing:\n  ${join(r.prefix, "node_modules", "@opum-ai", "core", "bin", "opum.cjs")}\nInstall Core again with:\n  npm.cmd install -g --ignore-scripts @opum-ai/core@1.0.3\nThen run the Opum command again.`);
      expect([r.end, r.why, r.setups]).toEqual([STOPPED, "The Opum installer stopped with code 1.", []]);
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
      for (const [name, tool] of [["yarnOwner", "yarn global add"], ["pnpmOwner", "pnpm add -g"], ["voltaOwner", "volta install"]] as const) {
        expect(got[name]!.said).toEndWith(`\n  ${tool} @opum-ai/core@1.0.3\nThen run:\n  opum setup\n\nNothing was changed.`);
        expect(got[name]!.installs).toEqual([]);
      }
      expect(got.userNamedVolta!.installs).toEqual(["npm install -g --ignore-scripts @opum-ai/core@1.0.3"]);
      expect(got.bunOwner!.installs).toEqual(["bun add -g --ignore-scripts @opum-ai/core@1.0.3"]);
    });

    test("follows BUN_INSTALL_GLOBAL_DIR, and gives Bun's own remedy", () => {
      expect(got.bunGlobalDir!.said).toContain(`Its global folder is ${join(got.bunGlobalDir!.prefix, "..", "own", "node_modules")}\n`);
      expect(got.bunReadOnly!.said).toContain("Bun can't write to its global folder:\n");
      expect(got.bunReadOnly!.said).toContain('\n  $env:BUN_INSTALL = "$HOME\\bun-global"\n');
      expect(got.bunReadOnly!.said).not.toContain("npm");
    });

    test("is not misled by a caller's own $LASTEXITCODE", () => {
      expect(Object.values(shadowed).map((r) => r.code)).toEqual([1, 1]);
      expect(shadowed.STUB_INSTALL_FAILS!.out).toContain("npm could not install Opum Core.");
    });

    test("in a person's window sets the code and does not throw", () => {
      expect([windowStop.end, windowSetup.end]).toEqual(["code=1 threw=False moved=False", "code=7 threw=False moved=False"]);
    });

    test.skipIf(consoleless)("control: without its console, PowerShell 7 cannot start even a bare node", async () => {
      const result = await shell(exe, `${NO_CONSOLE} $said = try { "$(& node --version)" } catch { "$_" }; Write-Output "@@ $said"`, world({}).env);
      expect(result.out.split("@@ ")[1]).toContain("getting the console mode");
    }, 30_000);

    test("installs below a home with letters outside ASCII, on any code page and without a console", () => {
      expect(foreign.map((r) => [r.end, r.installs.length, r.setups, r.end === OK ? "" : r.why])).toEqual(Array(consoleless ? 5 : 4).fill([OK, 1, ["setup --yes"], ""]));
    });

    test("leaves a current Core, replaces an older one and takes OPUM_VERSION", () => {
      expect(got.already!.said).toEndWith("\nOpum Core 1.0.3 is already installed.");
      expect([got.already!.end, got.already!.installs, got.already!.setups]).toEqual([OK, [], ["setup --yes"]]);
      expect(got.replacing!.said).toEndWith("\nReplacing Opum Core 1.0.2 with 1.0.3 ...");
      expect(got.pinned!.installs).toEqual(["npm install -g --ignore-scripts @opum-ai/core@1.0.4"]);
      expect(got.pinned!.calls.filter((c) => c.args[0] === "view")).toEqual([]);
    });

    test("keeps the code of a failed setup, and throws without a person", () => {
      expect([got.setupFails!.end, got.setupFails!.setups]).toEqual(["code=7 threw=True moved=False", ["setup --yes"]]);
      expect([failedCode, fineCode]).toEqual([1, 0]);
    });

    test("says when npm could not install Core, and starts no setup", () => {
      const r = got.installFails!;
      expect(r.said).toEndWith("\nnpm could not install Opum Core. The message above says why.\nTo try again, run the same command.");
      expect(r.said).not.toContain("Nothing was changed.");
      expect([r.end, r.setups]).toEqual([STOPPED, []]);
    });

    test("--dry-run installs nothing", () => {
      expect(got.dryNew!.said).toBe("Nothing is changed. The script would run:\n  npm.cmd install -g --ignore-scripts @opum-ai/core@1.0.3\n  opum setup\nAfter Core is installed, opum setup --dry-run shows the rest.");
      expect([got.dryNew!.end, got.dryNew!.installs, got.dryNew!.setups, got.dryNew!.unchanged]).toEqual([OK, [], [], true]);
      expect([got.dryThere!.installs, got.dryThere!.setups]).toEqual([[], ["setup --dry-run"]]);
    });

    test("uses Bun when there is no npm, and another tool's Core that has setup", () => {
      expect(got.bunOnly!.said).toStartWith("Using Bun 11.0.0 at ");
      expect([got.bunOnly!.end, got.bunOnly!.installs, got.bunOnly!.setups]).toEqual([OK, ["bun add -g --ignore-scripts @opum-ai/core@1.0.3"], ["setup --yes"]]);
      expect([got.pnpmWithSetup!.end, got.pnpmWithSetup!.installs, got.pnpmWithSetup!.setups]).toEqual([OK, [], ["setup --yes"]]);
    });
  });
});
