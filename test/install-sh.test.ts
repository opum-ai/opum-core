/**
 * install/install.sh (OCORE-83). Every run has a built environment: PATH holds only stand-ins and
 * HOME and ZDOTDIR are a temporary folder, so no run can reach the real npm, Bun or a login. Before
 * a shell runs the script, it is asked which npm it sees and where that npm installs.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

// The rows run side by side, so one can wait for another.
setDefaultTimeout(90_000);

const root = join(__dirname, "..");
const script = readFileSync(join(root, "install/install.sh"), "utf8");
const fixtures = join(__dirname, "fixtures/installer");
const posixHost = process.platform !== "win32";

/** The shells the script must work in. A missing one fails its tests; none is skipped. */
const SHELLS: Record<string, string[]> =
  process.platform === "darwin"
    ? { dash: ["/bin/dash"], "bash 3.2": ["/bin/bash"], zsh: ["/bin/zsh"] }
    : {
        dash: ["/usr/bin/dash"],
        bash: ["/usr/bin/bash"],
        zsh: [Bun.which("zsh") ?? "zsh"],
        busybox: [Bun.which("busybox") ?? "busybox", "sh"],
      };
const FIRST = Object.values(SHELLS)[0]!;
/** The cuts take most of the time: one shell per system, the one people pipe into there. */
const CUT_SHELLS = Object.entries(SHELLS).filter(([name]) => name === (process.platform === "darwin" ? "bash 3.2" : "dash"));
/** Where to cut: after every character on Linux; on macOS after every line, and after every character from the end of the last function. */
const cutPoints = (text: string, from: number) => {
  const last = text.lastIndexOf("\n}\n\nopum_install");
  return Array.from({ length: text.length - from }, (_, i) => from + i).filter((at) => process.platform !== "darwin" || at >= last || text[at - 1] === "\n");
};

const made: string[] = [];
afterAll(() => {
  for (const pid of groups) endGroup(pid);
  for (const dir of made) {
    Bun.spawnSync(["/bin/chmod", "-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

const program = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

/** The stand-in for a Core that Bun installed: Bun's command is a link into this
 * file, so it answers as the command and runs as the entry. Before 1.0.3
 * `setup --help` ends as the real 1.0.2 does: exit 1 and "no module" on the
 * error output, as bin/opum.cjs of this repository words it. */
const BUN_CORE = [
  "#!/usr/bin/env node",
  '"use strict";',
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const args = process.argv.slice(2);',
  'const dir = path.join(path.dirname(fs.realpathSync(process.argv[1])), "..");',
  'const version = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;',
  'if (args[0] === "--version") {',
  "  console.log(version);",
  '} else if (args[0] === "setup" && args[1] === "--help") {',
  '  if (version < "1.0.3") {',
  "    console.error(\"opum: no module 'setup' (looked for opum-setup on PATH); run 'opum list' to see installed modules\");",
  "    process.exit(1);",
  "  }",
  '} else if (args[0] === "setup") {',
  '  fs.appendFileSync(process.env.STUB_LOG, "core " + args.join(" ") + " | tty=" + Boolean(process.stdin.isTTY) + "\\n");',
  "  process.exitCode = Number(process.env.STUB_EXIT ?? 0);",
  "} else {",
  "  process.exitCode = 1;",
  "}",
  "",
].join("\n");
/** The package and the command link `bun add` leaves, as the real Bun makes them. */
const bunAdd = (fx: string) => `
  /bin/mkdir -p "${fx}/home/.bun/install/global/node_modules/@opum-ai/core/bin" "${fx}/home/.bun/bin"
  printf '%s' '${Buffer.from(BUN_CORE).toString("base64")}' | /usr/bin/base64 -d > "${fx}/home/.bun/install/global/node_modules/@opum-ai/core/bin/opum.cjs"
  /bin/chmod 755 "${fx}/home/.bun/install/global/node_modules/@opum-ai/core/bin/opum.cjs"
  printf '{"version":"%s"}' "\${last##*@}" > "${fx}/home/.bun/install/global/node_modules/@opum-ai/core/package.json"
  /bin/ln -sf ../install/global/node_modules/@opum-ai/core/bin/opum.cjs "${fx}/home/.bun/bin/opum"`;
const bunBin = (fx: string) => `[ "$*" != "pm bin -g" ] || { echo "${fx}/home/.bun/bin"; exit 0; }`;

/** An npm stand-in that installs into `prefix` and records every call with its folder.
 * Like npm: with Core's package folder there it removes whatever stands at its command
 * path and links its own; without it, an occupied path is an EEXIST refusal unless forced. */
const npmStub = (fx: string, prefix: string) => `
echo "npm:${prefix.slice(fx.length)} $* | cwd=$PWD" >> "$STUB_LOG"
case "$1 $2" in
  "--version ") echo 11.21.3 ;;
  "root -g") if [ -n "$STUB_ROOT_FAIL" ]; then exit 1; fi; printf '%b\\n' "\${STUB_ROOT-${prefix}/lib/node_modules}" ;;
  "prefix -g") if [ -n "$STUB_PREFIX_FAIL" ]; then exit 1; fi; echo "\${STUB_PREFIX-${prefix}}" ;;
  "view @opum-ai/core") if [ -n "$STUB_VIEW_FAIL" ]; then exit 1; fi; printf '%b\\n' "\${STUB_LATEST-1.0.3}" ;;
  "install -g")
    if ! [ -c /dev/stdin ]; then echo "npm was given the script's input" >> "$STUB_LOG"; fi
    for last; do :; done
    if [ -n "$STUB_FORCE_LOG" ]; then echo "force=\${npm_config_force-}" >> "$STUB_LOG"; fi
    core="${prefix}/lib/node_modules/@opum-ai/core"
    cmd="${prefix}/bin/opum"
    force=false
    case " $* " in
      *" --no-force "*) force=false ;;
      *" --force "*) force=true ;;
      *) case "\${npm_config_force:-\${NPM_CONFIG_FORCE-}}" in true|1|yes|on) force=true ;; esac ;;
    esac
    if [ ! -d "$core" ] && { [ -e "$cmd" ] || [ -L "$cmd" ]; }; then
      if [ "$force" != true ]; then echo "npm error EEXIST: file already exists" >&2; exit 1; fi
    fi
    if [ -n "$STUB_FAIL" ]; then echo "npm error boom" >&2; exit 1; fi
    /bin/mkdir -p "$core/bin"
    printf '{"version":"%s"}' "\${last##*@}" > "$core/package.json"
    if [ -n "$STUB_BROKEN" ]; then echo 'not javascript (' > "$core/bin/opum.cjs"
    elif [ -z "$STUB_NO_ENTRY" ]; then /bin/cp "${fixtures}/core.js" "$core/bin/opum.cjs"; fi
    /bin/mkdir -p "${prefix}/bin"
    if [ -n "$STUB_NO_COMMAND" ]; then
      /bin/rm -rf "$cmd"
    else
      printf '#!/bin/sh\\n%s\\n' "\${STUB_COMMAND-echo \${last##*@}}" > "$core/bin/opum"
      /bin/chmod 755 "$core/bin/opum"
      /bin/rm -rf "$cmd"
      /bin/ln -s ../lib/node_modules/@opum-ai/core/bin/opum "$cmd"
    fi ;;
esac`;

interface Machine {
  /** Stand-ins taken away, or added or replaced by their shell text. */
  without?: string[];
  stubs?: (fx: string) => Record<string, string>;
  env?: (fx: string) => Record<string, string>;
  osRelease?: string;
  setup?: (fx: string) => void;
  /** Points the script's /mnt/ at the temporary folder, where the stand-ins lie. */
  mnt?: boolean;
  /** The folder the script is started in; the home folder when not given. */
  cwd?: string;
}

/** A machine in a temporary folder: Linux, Node 22, npm, Git, and no Core. */
function machine(options: Machine = {}) {
  const fx = realpathSync(mkdtempSync(join(tmpdir(), "opum-install-")));
  made.push(fx);
  for (const dir of ["bin", "home", "npm-global/lib/node_modules", "npm-global/bin"])
    mkdirSync(join(fx, dir), { recursive: true });
  const node = realpathSync(Bun.which("node")!);
  const realLs = Bun.which("ls") ?? "/bin/ls";
  const realReadlink = Bun.which("readlink") ?? "/usr/bin/readlink";
  const stubs: Record<string, string> = {
    uname: 'echo "${STUB_UNAME-Linux}"',
    id: 'echo "${STUB_UID-501}"',
    node: `echo "node cwd=$PWD $1" >> "$STUB_LOG.node"; exec "${node}" --require "${fixtures}/fake-node.js" "$@"`,
    npm: npmStub(fx, join(fx, "npm-global")),
    git: "exit 0",
    mktemp: 'exec /usr/bin/mktemp "$@"',
    pkill: 'exec /usr/bin/pkill "$@"',
    rm: 'exec /bin/rm "$@"',
    rmdir: 'exec /bin/rmdir "$@"',
    sleep: 'exec /bin/sleep "$@"',
    ls: `exec "${realLs}" "$@"`,
    readlink: `exec "${realReadlink}" "$@"`,
    ...options.stubs?.(fx),
  };
  for (const [name, body] of Object.entries(stubs))
    if (!options.without?.includes(name)) program(join(fx, "bin", name), body);
  writeFileSync(join(fx, "os-release"), options.osRelease ?? "ID=debian\n");
  writeFileSync(join(fx, "log"), "");
  options.setup?.(fx);
  // Two paths a test can't fake through PATH are pointed into the temporary folder.
  const text = script.replaceAll("/etc/os-release", `${fx}/os-release`).replaceAll("/usr/bin/git", `${fx}/bin/git`).replaceAll("/mnt/*)", options.mnt ? `${fx}/*)` : "/mnt/*)");
  const env = { PATH: `${fx}/bin`, HOME: `${fx}/home`, ZDOTDIR: `${fx}/home`, STUB_LOG: `${fx}/log`, TMPDIR: fx, ...options.env?.(fx) };
  return { fx, env, text, cwd: join(fx, options.cwd ?? "home"), log: () => readFileSync(join(fx, "log"), "utf8").split("\n").filter(Boolean) };
}
type Fixture = ReturnType<typeof machine>;

/** Every file and folder of the home and the npm folders, with its content. */
function folders(fx: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(fx, dir)).flatMap((name) => {
      const path = `${dir}/${name}`;
      const info = lstatSync(join(fx, path));
      if (info.isSymbolicLink()) return [`${path} -> ${readlinkSync(join(fx, path))}`];
      if (info.isDirectory()) return [path, ...walk(path)];
      return [`${path} ${createHash("sha256").update(readFileSync(join(fx, path))).digest("hex")}`];
    });
  return readdirSync(fx)
    .filter((name) => name === "home" || name.startsWith("npm"))
    .flatMap(walk)
    .sort();
}

/** argv behind the guard: at most `seconds`, and gone with this test run. */
const guarded = (argv: string[], seconds = 75) => ["/bin/sh", join(fixtures, "guard.sh"), String(seconds), ...argv];
const groups = new Set<number>();
const endGroup = (pid: number) => {
  groups.delete(pid);
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Nothing of it is left.
  }
};

async function spawn(m: Fixture, argv: string[], input: string, env: Record<string, string> = m.env) {
  const run = Bun.spawn(guarded(argv), { env, cwd: m.cwd, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", detached: true });
  groups.add(run.pid);
  try {
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { code, out, err };
  } finally {
    endGroup(run.pid);
  }
}

const checked = new Set<string>();
/** Fails unless this shell, with this environment, sees only stand-ins and temporary folders. */
async function preflight(m: Fixture, shell: string[]) {
  const seen = (await spawn(m, [...shell, "-c", "command -v npm; npm root -g; command -v bun; true"], "", Object.fromEntries(Object.entries(m.env).filter(([name]) => !name.startsWith("STUB_ROOT"))))).out;
  const lines = seen.split("\n").filter(Boolean);
  for (const line of lines) expect(line.startsWith(`${m.fx}/`), `${shell.join(" ")} sees ${line}`).toBe(true);
  writeFileSync(join(m.fx, "log"), "");
  if (!checked.has(shell[0]!)) {
    checked.add(shell[0]!);
    console.log(`preflight ${shell.join(" ")}: npm ${lines[0]?.slice(m.fx.length)}, global ${lines[1]?.slice(m.fx.length)}`);
  }
}

/** The script through a pipe, as `curl ... | sh -s -- <args>` gives it. */
async function install(m: Fixture, args: string[] = ["--yes"], shell = FIRST, text = m.text) {
  if (m.env.PATH.startsWith(m.fx) && Bun.which("npm", { PATH: m.env.PATH })) await preflight(m, shell);
  return await spawn(m, [...shell, "-s", "--", ...args], text);
}

const CUT_ARGS = ["--yes", "--products", "none"];
const recording: Machine = { stubs: () => ({ uname: 'echo "ran $STUB_CUT" >> "$STUB_LOG"; echo Linux' }) };

/** Gives a shell each prefix of `text` of at least `from` characters; returns the lengths that ran. */
async function cutsThatRan(m: Fixture, shell: string[], text: string, from: number): Promise<number[]> {
  const left = cutPoints(text, from);
  const worker = async () => {
    for (let length = left.shift(); length !== undefined; length = left.shift()) {
      const run = Bun.spawn(guarded([...shell, "-s", "--", ...CUT_ARGS], 20), {
        env: { ...m.env, STUB_CUT: String(length) },
        cwd: m.cwd,
        stdin: Buffer.from(text.slice(0, length)),
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      });
      groups.add(run.pid);
      await run.exited;
      endGroup(run.pid);
    }
  };
  await Promise.all(Array.from({ length: availableParallelism() * 2 }, worker));
  return m.log().filter((line) => line.startsWith("ran ")).map((line) => Number(line.slice(4))).sort((x, y) => x - y);
}

const installs = (m: Fixture) => m.log().filter((line) => / (install|add) /.test(line));

const NOTHING = "\n\nNothing was changed.\n";
const NEW_TERMINAL = "Then open a new terminal and run the Opum command again.";
const NO_NODE = "Opum needs Node.js 22 or newer, and this computer has no Node.js.";
const PAGE = `Get it from https://nodejs.org/en/download\n${NEW_TERMINAL}`;
const OWN_FOLDER = `  mkdir -p ~/.npm-global
  npm config set prefix ~/.npm-global
  export PATH="$HOME/.npm-global/bin:$PATH"
Add the last line to your shell's profile too, so that it stays.`;
const ownNode = (command: string) =>
  `${NO_NODE}\nInstall it with npm:\n  ${command}\nThen give npm a folder of your own, so that it never needs sudo:\n${OWN_FOLDER}\nThen run the Opum command again.`;
const git = (command: string) => `Opum needs Git, and this computer has no Git.\nInstall it with:\n  ${command}\n${NEW_TERMINAL}`;

const darwin = () => ({ STUB_UNAME: "Darwin" });
const aptCache = (version: string) => () => ({
  "apt-cache": version ? `printf 'Package: nodejs\\nVersion: ${version}\\n'` : "exit 0",
});
const linux = (osRelease: string): Machine => ({ without: ["node"], osRelease });
const noGit = (osRelease: string): Machine => ({ without: ["git"], osRelease });
/** A Core that another tool installed: `opum` on PATH, and nothing in npm's folder. */
const otherCore = (folder: string, hasSetup = false): Machine => ({
  setup: (fx) => {
    mkdirSync(join(fx, folder), { recursive: true });
    const help = hasSetup ? "echo 'Usage: opum setup [options]'" : "echo 'opum: unknown module' >&2";
    program(
      join(fx, folder, "opum"),
      `case "$*" in --version) echo 1.0.2 ;; "setup --help") ${help} ;; *) echo "other $*" >> "$STUB_LOG" ;; esac`,
    );
  },
  env: (fx) => ({ PATH: `${fx}/bin:${fx}/${folder}` }),
});
const other = (tool: string, command: string) =>
  `Opum Core 1.0.2 is here already, installed with ${tool}. Update it with the same tool:\n  ${command}\nThen run:\n  opum setup`;

/** One row per stop of the plan's section 2.2: the machine, the options and the exact text. */
const STOPS: [string, Machine, string, string[]?][] = [
  ["Git Bash", { env: () => ({ STUB_UNAME: "MINGW64_NT-10.0" }) }, "This is Git Bash on Windows. Open PowerShell and run:\n  irm https://opum.ai/install.ps1 | iex"],
  ["another system", { env: () => ({ STUB_UNAME: "FreeBSD" }) }, "Opum runs on macOS, Linux and Windows. This system is FreeBSD."],
  ["another processor", { env: () => ({ STUB_ARCH: "ia32" }) }, "Opum runs on x64 and arm64 processors. This Node.js is built for ia32."],
  ["Alpine", { env: () => ({ STUB_LIBC: "musl" }) }, "Opum doesn't run on Alpine Linux yet. It needs a Linux with glibc, such as Debian, Ubuntu or Fedora."],
  ["sudo", { env: () => ({ SUDO_USER: "sam", STUB_UID: "0" }) }, "Please run this command again without sudo.\nOpum installs into your own folders and needs no administrator rights."],
  ["old Node.js", { env: () => ({ STUB_NODE: "20.20.2" }) }, `Opum needs Node.js 22 or newer. This computer has 20.20.2.\n${PAGE}`],
  ["no Node.js, macOS with Homebrew", { without: ["node"], env: darwin, stubs: () => ({ brew: "exit 0", "xcode-select": "exit 0" }) }, `${NO_NODE}\nInstall it with:\n  brew install node\n${NEW_TERMINAL}`],
  ["no Node.js, macOS without Homebrew", { without: ["node"], env: darwin, stubs: () => ({ "xcode-select": "exit 0" }) }, `${NO_NODE}\n${PAGE}`],
  ["no Node.js, Ubuntu 26.04", { ...linux("ID=ubuntu\n"), stubs: aptCache("22.22.1+dfsg-1ubuntu1") }, ownNode("sudo apt install nodejs npm")],
  ["no Node.js, Debian 13", { ...linux("ID=debian\n"), stubs: aptCache("20.19.2+dfsg-1") }, `${NO_NODE}\nThe package of your system is Node.js 20, which is too old.\n${PAGE}`],
  ["no Node.js, Ubuntu 24.04", { ...linux("ID=ubuntu\n"), stubs: aptCache("18.19.1+dfsg-6") }, `${NO_NODE}\nThe package of your system is Node.js 18, which is too old.\n${PAGE}`],
  ["no Node.js, apt without package lists", { ...linux("ID=debian\n"), stubs: aptCache("") }, `${NO_NODE}\n${PAGE}`],
  ["no Node.js, Fedora", linux('ID=fedora\nVERSION_ID=45\n'), ownNode("sudo dnf install nodejs npm")],
  ["no Node.js, Arch", linux("ID=arch\n"), ownNode("sudo pacman -S nodejs npm")],
  ["no Node.js, openSUSE Leap 16.1", linux('ID="opensuse-leap"\nVERSION_ID="16.1"\n'), ownNode("sudo zypper install nodejs-default npm-default")],
  ["no Node.js, openSUSE Leap 15.6", linux('ID="opensuse-leap"\nVERSION_ID="15.6"\n'), `${NO_NODE}\n${PAGE}`],
  ["no Node.js, openSUSE Tumbleweed", linux('ID="opensuse-tumbleweed"\n'), ownNode("sudo zypper install nodejs-default npm-default")],
  ["no Node.js, another Linux", linux("ID=void\n"), `${NO_NODE}\n${PAGE}`],
  ["no Git, macOS", { without: ["git"], env: darwin }, git("xcode-select --install")],
  [
    "no Git, macOS with only the /usr/bin/git that opens a window",
    { env: darwin, stubs: () => ({ "xcode-select": "exit 2" }) },
    git("xcode-select --install"),
  ],
  ["no Git, Ubuntu", noGit("ID=ubuntu\nID_LIKE=debian\n"), git("sudo apt install git")],
  ["no Git, a relative of Debian", noGit("ID=mint\nID_LIKE=ubuntu\n"), git("sudo apt install git")],
  ["no Git, Fedora", noGit("ID=fedora\n"), git("sudo dnf install git")],
  ["no Git, Arch", noGit("ID=arch\n"), git("sudo pacman -S git")],
  ["no Git, openSUSE", noGit('ID="opensuse-leap"\n'), git("sudo zypper install git")],
  ["no Git, another Linux", noGit("ID=void\n"), `Opum needs Git, and this computer has no Git.\nGet it from https://git-scm.com/downloads\n${NEW_TERMINAL}`],
  ["no npm and no Bun", { without: ["npm"] }, "Opum needs npm, and this computer has no npm.\nIt normally comes with Node.js. Get both from https://nodejs.org/en/download"],
  [
    "no terminal and no --yes",
    {},
    "There is no terminal here to ask questions. To install Opum without questions, run:\n  curl -fsSL https://opum.ai/install.sh | sh -s -- --yes\nThis installs Core, Tasks and Context, and Tracker if Bun is there.",
    [],
  ],
  ...["latest", "1.0.2", "0.9.9", "1.0", "v1.0.3", "1.0.3.1", "1..3"].map(
    (version): [string, Machine, string] => [
      `OPUM_VERSION ${version}`,
      { env: () => ({ OPUM_VERSION: version }) },
      `OPUM_VERSION must be a full version from 1.0.3 on, such as 1.0.3. It is "${version}".`,
    ],
  ),
  ["Core of pnpm", otherCore("home/Library/pnpm"), other("pnpm", "pnpm add -g @opum-ai/core@1.0.3")],
  ["Core of Yarn", otherCore("home/.yarn/bin"), other("yarn", "yarn global add @opum-ai/core@1.0.3")],
  ["Core of Volta", otherCore("home/.volta/bin"), other("volta", "volta install @opum-ai/core@1.0.3")],
];

describe.skipIf(!posixHost).concurrent("install.sh stops and changes nothing (S3, S6)", () => {
  test.each(STOPS.map(([name, options, text, args = ["--yes"]]) => [name, options, text, args] as const))("%s", async (_name, options, text, args) => {
    const m = machine(options);
    const before = folders(m.fx);
    const run = await install(m, args);
    expect(run.err).toBe(`${text}${NOTHING}`);
    expect(run.out).toBe(args.length === 0 ? header(m) : "");
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  // S4. Root writes anywhere, so this row needs a normal user; CI runs as one.
  test("an npm folder that isn't writable stops before the install", async () => {
    expect(process.getuid?.()).not.toBe(0);
    const m = machine();
    chmodSync(join(m.fx, "npm-global/lib/node_modules"), 0o555);
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.err).toBe(
      `npm can't write to its global folder:\n  ${m.fx}/npm-global/lib/node_modules\nGive npm a folder of your own:\n${OWN_FOLDER}\nOr install Node.js with a version manager such as nvm or fnm.\nThen run the Opum command again.${NOTHING}`,
    );
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });
});

const calls = (m: Fixture) => m.log().filter((line) => !/ (--version|root|prefix|view|pm) /.test(`${line.split(" | ")[0]} `));
/** Core 1.0.0 to 1.0.2 know no setup, as the real ones. */
const OLD_CORE = `[ "$1" != setup ] || { echo "opum: no module 'setup' (looked for opum-setup on PATH); run 'opum list' to see installed modules" >&2; exit 1; }; `;
const core = (m: Pick<Fixture, "fx">, version: string) => {
  const dir = join(m.fx, "npm-global/lib/node_modules/@opum-ai/core");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(m.fx, "npm-global/bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), `{"version":"${version}"}`);
  writeFileSync(join(dir, "bin/opum.cjs"), readFileSync(join(fixtures, "core.js")));
  program(join(dir, "bin/opum"), `${/^1\.0\.[0-2]$/.test(version) ? OLD_CORE : ""}echo ${version}`);
  rmSync(join(m.fx, "npm-global/bin/opum"), { force: true });
  symlinkSync("../lib/node_modules/@opum-ai/core/bin/opum", join(m.fx, "npm-global/bin/opum"));
};
const header = (m: Fixture) => `Using npm 11.21.3 at ${m.fx}/bin/npm\nIts global folder is ${m.fx}/npm-global/lib/node_modules\n`;

describe.skipIf(!posixHost).concurrent("install.sh installs and starts setup", () => {
  // The control of the cut test: the whole script does call npm, and does change a folder.
  test.each(Object.entries(SHELLS))("the whole script in %s", async (_name, shell) => {
    const m = machine();
    const before = folders(m.fx);
    const run = await install(m, ["--yes", "--products", "tasks,context"], shell);
    expect(run).toEqual({ code: 0, out: `${header(m)}Installing Opum Core 1.0.3 ...\n`, err: "" });
    expect(calls(m)).toEqual([
      "npm:/npm-global install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3 | cwd=/",
      "core setup --yes --products tasks,context | tty=false",
    ]);
    // Every call of npm is made from the root folder, so no project's .npmrc is read.
    expect(m.log().filter((line) => line.startsWith("npm:") && !line.endsWith("| cwd=/"))).toEqual([]);
    expect(folders(m.fx)).not.toEqual(before);
  });

  // Every prefix of the script, character by character, each in a shell of its own.
  test.each(CUT_SHELLS)("a script cut short in %s runs nothing (S2)", async (name, shell) => {
    const m = machine(recording);
    await preflight(m, shell);
    const before = folders(m.fx);
    // A cut that loses only the final newline is the complete script: it runs, with all options.
    const ran = await cutsThatRan(m, shell, m.text, 1);
    expect(ran, `${name}: a cut script ran something`).toEqual([m.text.length - 1]);
    expect(calls(m).at(-1)).toBe(`core setup ${CUT_ARGS.join(" ")} | tty=false`);
    expect(folders(m.fx)).not.toEqual(before);
  }, 600_000);

  // The control: with the call outside a group, a cut name of the function runs without its options.
  test.each(CUT_SHELLS)("the cut test catches a call that stands alone, in %s", async (_name, shell) => {
    const m = machine(recording);
    await preflight(m, shell);
    const alone = m.text.replace("\n{\nopum_install() {", "\nopum_install() {").replace(/\n}\n$/, "\n");
    expect(alone.endsWith('\n}\n\nopum_install "$@"\n')).toBe(true);
    const ran = await cutsThatRan(m, shell, alone, alone.lastIndexOf("\n}\n"));
    // Cut after the bare name, the whole script ran, and no option arrived.
    expect(ran).toContain(alone.lastIndexOf("\nopum_install") + "\nopum_install".length);
  }, 120_000);

  test("another version is replaced, the same one is left alone", async () => {
    const older = machine();
    core(older, "1.0.2");
    expect((await install(older)).out).toBe(`${header(older)}Replacing Opum Core 1.0.2 with 1.0.3 ...\n`);
    const same = machine();
    core(same, "1.0.3");
    const before = folders(same.fx);
    expect((await install(same)).out).toBe(`${header(same)}Opum Core 1.0.3 is already installed.\n`);
    expect(calls(same)).toEqual(["core setup --yes | tty=false"]);
    expect(folders(same.fx)).toEqual(before);
  });

  test("OPUM_VERSION is installed as it is, without asking the registry", async () => {
    for (const version of ["1.0.3", "1.0.10", "1.2.0", "2.0.0"]) {
      const m = machine({ env: () => ({ OPUM_VERSION: version }) });
      expect((await install(m)).code).toBe(0);
      expect(installs(m)).toEqual([`npm:/npm-global install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@${version} | cwd=/`]);
      expect(m.log().filter((line) => line.includes(" view "))).toEqual([]);
    }
  });

  test("setup's exit code is the script's", async () => {
    expect((await install(machine({ env: () => ({ STUB_EXIT: "6" }) }))).code).toBe(6);
  });

  test("a folder for npm that doesn't exist yet is writable when its parent is", async () => {
    const m = machine({ setup: (fx) => rmSync(join(fx, "npm-global"), { recursive: true }) });
    expect((await install(m)).code).toBe(0);
    expect(installs(m)).toHaveLength(1);
  });

  test("root without sudo, as in a container, is fine", async () => {
    for (const env of [{ STUB_UID: "0" }, { STUB_UID: "0", SUDO_USER: "root" }, { SUDO_USER: "sam" }])
      expect((await install(machine({ env: () => env }))).code).toBe(0);
  });

  test("Bun installs when there is no npm", async () => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
${bunBin(fx)}
case "$1" in
  --version) echo 1.3.14 ;;
  pm) [ -f package.json ] || { echo 'error: No package.json was found' >&2; exit 1; }
    echo 1.0.3 ;;
  add) for last; do :; done
    ${bunAdd(fx)} ;;
esac`,
      }),
    });
    const run = await install(m);
    expect(run.out).toBe(`Using Bun 1.3.14 at ${m.fx}/bin/bun\nIts global folder is ${m.fx}/home/.bun/install/global/node_modules\nInstalling Opum Core 1.0.3 ...\n`);
    expect(calls(m)).toEqual(["bun add -g --ignore-scripts @opum-ai/core@1.0.3 | cwd=/", "core setup --yes | tty=false"]);
    expect(m.log().find((line) => line.startsWith("bun pm "))).toStartWith(`bun pm view @opum-ai/core version | cwd=${m.fx}/opum.`);
  });

  test("--dry-run without Core shows the script's own steps and changes nothing", async () => {
    const m = machine();
    const before = folders(m.fx);
    const run = await install(m, ["--dry-run"]);
    expect(run.out).toBe(
      "Nothing is changed. The script would run:\n  npm install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\n  opum setup\nAfter Core is installed, opum setup --dry-run shows the rest.\n",
    );
    expect(run.code).toBe(0);
    expect(calls(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("--dry-run with this Core starts setup --dry-run", async () => {
    const m = machine();
    core(m, "1.0.3");
    expect((await install(m, ["--dry-run"])).code).toBe(0);
    expect(calls(m)).toEqual(["core setup --dry-run | tty=false"]);
  });

  test("a Core of pnpm that has setup is used as it is", async () => {
    const m = machine(otherCore("home/Library/pnpm", true));
    const run = await install(m);
    expect(run.out).toBe("Opum Core 1.0.2 is already installed.\n");
    expect(calls(m)).toEqual(["other setup --yes"]);
  });

  // S23. A shell's startup file puts a second npm first: the script names that one.
  test("a startup file that changes PATH: the named npm is the one that changes", async () => {
    const zsh = SHELLS.zsh!;
    const m = machine({
      setup: (fx) => {
        for (const dir of ["second", "npm-second/lib/node_modules", "npm-second/bin"]) mkdirSync(join(fx, dir), { recursive: true });
        program(join(fx, "second/npm"), npmStub(fx, join(fx, "npm-second")));
        writeFileSync(join(fx, "home/.zshenv"), `export PATH="${fx}/second:$PATH"\n`);
      },
    });
    const firstFolder = () => folders(m.fx).filter((entry) => entry.startsWith("npm-global"));
    const before = folders(m.fx);
    const first = firstFolder();
    const run = await install(m, ["--yes"], zsh);
    expect(run.out).toBe(
      `Using npm 11.21.3 at ${m.fx}/second/npm\nIts global folder is ${m.fx}/npm-second/lib/node_modules\nInstalling Opum Core 1.0.3 ...\n`,
    );
    expect(firstFolder()).toEqual(first);
    const changed = folders(m.fx).filter((entry) => !before.includes(entry));
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((entry) => entry.startsWith("npm-second/"))).toBe(true);
  });
});

const FAILED = (name: string) => `${name} could not install Opum Core. The message above says why.\nTo try again, run the same command.\n`;
const NO_FOLDER = (command: string, name = "npm") => `${name} did not name its global folder.\nRun ${command} to see why, then run the Opum command again.${NOTHING}`;
/** $FX stands for the machine's temporary folder. */
const MISSING = (tool: string, folder: string, flags = "") =>
  `This file of Opum Core is missing:\n  $FX/${folder}/@opum-ai/core/bin/opum.cjs\nInstall Core again with:\n  ${tool} -g ${flags}--ignore-scripts @opum-ai/core@1.0.3\nThen run the Opum command again.\n`;
const NPM_MISSING = MISSING("npm install", "npm-global/lib/node_modules", "--no-force ");
const BUN_MISSING = MISSING("bun add", "home/.bun/install/global/node_modules", "--force ");
const UNUSABLE = (answer: string, name = "npm") =>
  `${name} gave an answer this script can't use: "${answer}". Nothing was changed. Check your npm settings, for example the file .npmrc in your home folder.\n`;
const bunStub = (fail: string) => ({
  without: ["npm"],
  stubs: () => ({ bun: `case "$1" in --version) echo 1.3.14 ;; pm) ${fail === "pm" ? "exit 1" : "echo 1.0.3"} ;; add) exit ${fail === "add" ? 1 : 0} ;; esac` }),
});
const staleOpum = { stubs: () => ({ opum: 'case "$1" in --version) echo 1.0.2 ;; *) echo "other $*" >> "$STUB_LOG" ;; esac' }) };
const SILENT = (name: string) => `${name} could not install Opum Core.\nTo try again, run the same command.\n`;
const env = (values: Record<string, string>): Machine => ({ env: () => values });

/** Each way npm, Bun or setup can fail: the exit code is that of the failure, and the text says so. */
const FAILURES: [string, Machine, number, string | RegExp][] = [
  ["the version lookup fails without a word", env({ STUB_VIEW_FAIL: "1" }), 1, `${SILENT("npm")}\nNothing was changed.\n`],
  ["the version lookup fails", { stubs: (fx) => ({ npm: `case "$1" in root) echo "${fx}/npm-global/lib/node_modules" ;; prefix) echo "${fx}/npm-global" ;; view) echo "npm error code ECONNREFUSED" >&2; exit 1 ;; *) echo 10.9.9 ;; esac` }) }, 1, `npm error code ECONNREFUSED\n${FAILED("npm")}\nNothing was changed.\n`],
  ["the version lookup answers a long text with control characters", env({ STUB_LATEST: `\\033[31m${"x".repeat(100)}` }), 1, UNUSABLE(`[31m${"x".repeat(76)}`)],
  ["Windows' npm on WSL", { ...env({ STUB_ROOT: "C:", WSL_DISTRO_NAME: "Ubuntu" }), stubs: (fx) => ({ npm: npmStub(fx, join(fx, "npm-global")) }), mnt: true }, 1, "The npm found here belongs to Windows. Install Node.js inside Linux, then run the same command again. Nothing was changed.\n"],
  ["the version lookup answers nothing", env({ STUB_LATEST: "" }), 1, UNUSABLE("")],
  ["the version lookup answers a page", env({ STUB_LATEST: "<html>" }), 1, UNUSABLE("<html>")],
  ["the version lookup answers two lines", env({ STUB_LATEST: "1.0.3\\n1.0.4" }), 1, UNUSABLE("1.0.31.0.4")],
  ["the global folder can't be asked", env({ STUB_ROOT_FAIL: "1" }), 1, NO_FOLDER("npm root -g")],
  ["the global folder is empty", env({ STUB_ROOT: "" }), 1, UNUSABLE("")],
  ["the global folder is not a full path", env({ STUB_ROOT: "lib/node_modules" }), 1, UNUSABLE("lib/node_modules")],
  ["the global folder is two lines", env({ STUB_ROOT: "/a\\n/b" }), 1, UNUSABLE("/a/b")],
  ["the prefix can't be asked", env({ STUB_PREFIX_FAIL: "1" }), 1, NO_FOLDER("npm prefix -g")],
  ["the prefix is empty", env({ STUB_PREFIX: "" }), 1, UNUSABLE("")],
  ["the install fails", env({ STUB_FAIL: "1" }), 1, `npm error boom\n${FAILED("npm")}`],
  ["the install ends with 0 and there is no program", env({ STUB_NO_ENTRY: "1" }), 1, NPM_MISSING],
  ["the same, with an older opum on PATH", { ...staleOpum, ...env({ STUB_NO_ENTRY: "1" }) }, 1, NPM_MISSING],
  ["the installed program doesn't start", env({ STUB_BROKEN: "1" }), 1, /SyntaxError/],
  ["setup ends with 6", env({ STUB_EXIT: "6" }), 6, ""],
  ["setup ends with 7", env({ STUB_EXIT: "7" }), 7, ""],
  ["setup ends with 130", env({ STUB_EXIT: "130" }), 130, ""],
  ["Bun's version lookup fails without a word", bunStub("pm"), 1, `${SILENT("Bun")}\nNothing was changed.\n`],
  ["Bun's install fails", bunStub("add"), 1, FAILED("Bun")],
  ["Bun's install ends with 0 and there is no program", bunStub("none"), 1, BUN_MISSING],
];

describe.skipIf(!posixHost).concurrent("install.sh when npm, Bun or setup fails", () => {
  test.each(FAILURES)("%s", async (_name, options, code, error) => {
    const m = machine(options);
    const run = await install(m);
    expect(run.code, run.err).toBe(code);
    if (typeof error === "string") expect(run.err).toBe(error.replaceAll("$FX", m.fx));
    else expect(run.err).toMatch(error);
    // Setup is started only where the program is there.
    if (error !== "") expect(calls(m).filter((line) => /^(core|other) /.test(line))).toEqual([]);
  });
});

const HELP = `Usage: opum setup [options]

Installs Opum's products, and its plugins for Claude Code and Codex.
It asks before it installs. You can run it again at any time.

Options:
  --yes               Don't ask. Installs Tasks, Context, and Tracker if Bun is there
  --products <list>   tasks, context, tracker, or none
  --skills <list>     Names of skills, all, or none
  --agents <list>     claude, codex
  --no-agents         Leave the coding agents alone
  --dry-run           Show the steps, change nothing
  --help              Print this help

Lists are separated by commas: --products tasks,context
`;

/** A machine whose npm installs into `global`, started in `cwd`. */
const at = (global: string, cwd: string, git = ""): Machine => ({
  cwd,
  stubs: (fx) => ({ npm: npmStub(fx, join(fx, global)) }),
  setup: (fx) => {
    for (const dir of [cwd, `${global}/lib/node_modules`, `${global}/bin`, git && `${git}/.git`])
      if (dir) mkdirSync(join(fx, dir), { recursive: true });
  },
});

describe.skipIf(!posixHost).concurrent("install.sh and the folder it is started in", () => {
  test.each([
    ["in a repository", at("project/npm-in", "project/sub", "project"), "npm's", "project/npm-in/lib/node_modules"],
    ["in a folder without .git", at("plain/npm-in", "plain"), "npm's", "plain/npm-in/lib/node_modules"],
    [
      "with Bun",
      { ...bunStub("none"), cwd: "plain", env: (fx: string) => ({ BUN_INSTALL: `${fx}/plain/bun` }), setup: (fx: string) => mkdirSync(join(fx, "plain")) },
      "Bun's",
      "plain/bun/install/global/node_modules",
    ],
  ] as [string, Machine, string, string][])("refuses a global folder inside the project: %s", async (_name, options, whose, folder) => {
    const m = machine(options);
    const run = await install(m);
    expect(run.err).toBe(
      `${whose} global folder lies inside the project folder you are in:\n  ${m.fx}/${folder}\nRun the command again from another folder, for example your home folder.${NOTHING}`,
    );
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
  });

  test.each([["node", "Node.js"], ["git", "Git"], ["npm", "npm"]])("%s only in a skipped PATH entry is named as such", async (file, name) => {
    const m = machine({
      without: [file],
      cwd: "plain",
      setup: (fx) => {
        mkdirSync(join(fx, "plain/tools"), { recursive: true });
        program(join(fx, "plain/tools", file), "exit 9");
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/plain/tools` }),
    });
    const run = await install(m);
    expect(run.err).toBe(`${name} is only found inside the folder you are in:\n  ${m.fx}/plain/tools\nRun the command again from another folder, for example your home folder.${NOTHING}`);
    expect(run.code).toBe(1);
  });

  test("started in home, a global folder below home is fine", async () => {
    for (const options of [at("home/.npm-global", "home"), at("home/.npm-global", "home", "home"), at("npm-global", "elsewhere")]) {
      const m = machine(options);
      expect((await install(m)).code).toBe(0);
      expect(installs(m)).toHaveLength(1);
    }
  });

  test.each(Object.entries(SHELLS))("in %s, PATH entries of the project and relative ones are not used", async (_name, shell) => {
    const stray = (fx: string) => {
      for (const dir of ["project/node_modules/.bin", "project/tools", "project/sub"]) mkdirSync(join(fx, dir), { recursive: true });
      mkdirSync(join(fx, "project/.git"));
      for (const dir of ["project/node_modules/.bin", "project/tools", "project/sub"])
        for (const name of ["npm", "node", "git", "uname"]) program(join(fx, dir, name), `echo "stray ${name}" >> "$STUB_LOG"; exit 9`);
    };
    const m = machine({
      cwd: "project/sub",
      setup: stray,
      env: (fx) => ({ PATH: `.::tools:${fx}/project/node_modules/.bin:${fx}/project/tools:${fx}/bin` }),
    });
    writeFileSync(join(m.fx, "log"), "");
    expect((await spawn(m, [...shell, "-s", "--", "--yes"], m.text)).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("stray"))).toEqual([]);
    expect(installs(m)).toHaveLength(1);
  });

  test.each(Object.entries(SHELLS))("in %s, a home folder with spaces and other letters works", async (_name, shell) => {
    const home = "Jöse Ñ 名";
    const m = machine({ ...at(`${home}/.npm-global`, home), env: (fx) => ({ HOME: `${fx}/${home}` }) });
    const run = await install(m, ["--yes"], shell);
    expect(run.out).toContain(`Its global folder is ${m.fx}/${home}/.npm-global/lib/node_modules\n`);
    expect(run.code, run.err).toBe(0);
    expect(calls(m).at(-1)).toBe("core setup --yes | tty=false");
  });

  test.each(Object.entries(SHELLS))("in %s, only the ten digits make an OPUM_VERSION", async (_name, shell) => {
    for (const version of ["١.٠.٣", "１.0.3", "1.0.³", "1.0.99999999999999999999"]) {
      const m = machine(env({ OPUM_VERSION: version, LC_ALL: "en_US.UTF-8" }));
      expect((await install(m, ["--yes"], shell)).err).toContain("OPUM_VERSION must be");
      expect(installs(m)).toEqual([]);
    }
  });

  test("a folder that is only named volta, yarn or pnpm doesn't own opum", async () => {
    for (const folder of ["volta/bin", "yarn/global/bin", "home/pnpm"]) {
      const m = machine(otherCore(folder));
      expect((await install(m)).code, folder).toBe(0);
      expect(installs(m)).toHaveLength(1);
    }
  });

  test("--help and an unknown option are answered before anything is installed", async () => {
    const help = machine();
    expect(await install(help, ["--yes", "--help"])).toEqual({ code: 0, out: HELP, err: "" });
    for (const option of ["--product", "tasks", "--json"]) {
      const m = machine();
      expect(await install(m, ["--yes", option])).toEqual({ code: 2, out: "", err: `opum: unknown option "${option}". Run opum setup --help.\n` });
      expect(m.log()).toEqual([]);
    }
    expect(help.log()).toEqual([]);
    const all = ["--yes", "--products", "none", "--skills", "all", "--agents", "claude", "--no-agents"];
    const m = machine();
    expect((await install(m, all)).code).toBe(0);
    expect(calls(m).at(-1)).toBe(`core setup ${all.join(" ")} | tty=false`);
  });
});

describe.skipIf(!posixHost).concurrent("install.sh, found by review", () => {
  test("a failed install over an older Core doesn't start the old one", async () => {
    const m = machine(env({ STUB_FAIL: "1" }));
    core(m, "1.0.2");
    expect((await install(m)).code).toBe(1);
    expect(calls(m).filter((line) => line.startsWith("core "))).toEqual([]);
  });

  test("Node.js without process.report is too old, not Alpine", async () => {
    const run = await install(machine(env({ STUB_NODE: "10.24.0", STUB_LIBC: "none" })));
    expect(run.err).toBe(`Opum needs Node.js 22 or newer. This computer has 10.24.0.\n${PAGE}${NOTHING}`);
  });

  test("Alpine is named before Node.js is asked for", async () => {
    const run = await install(machine({ without: ["node"], osRelease: "ID=alpine\n" }));
    expect(run.err).toBe(`Opum doesn't run on Alpine Linux yet. It needs a Linux with glibc, such as Debian, Ubuntu or Fedora.${NOTHING}`);
  });

  test("Node.js runs in the root folder", async () => {
    const m = machine();
    core(m, "1.0.2");
    expect((await install(m)).code).toBe(0);
    const runs = readFileSync(join(m.fx, "log.node"), "utf8").split("\n").filter((line) => line && !line.endsWith("opum.cjs"));
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs.filter((line) => !line.startsWith("node cwd=/ "))).toEqual([]);
  });

  test("a start folder that holds the system's tools says to go elsewhere", async () => {
    const m = machine({
      without: ["uname"],
      cwd: "system",
      setup: (fx) => {
        mkdirSync(join(fx, "system/bin"), { recursive: true });
        program(join(fx, "system/bin/uname"), "echo Linux");
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/system/bin` }),
    });
    expect((await install(m)).err).toBe(`Run the command again from another folder, for example your home folder.${NOTHING}`);
  });

  test.each([
    ["--products", []],
    ["--skills", ["--yes"]],
    ["--agents", [""]],
  ] as [string, string[]][])("%s without a list stops before anything", async (option, after) => {
    const m = machine();
    expect(await install(m, ["--yes", option, ...after])).toEqual({ code: 2, out: "", err: `opum: ${option} needs a list. Run opum setup --help.\n` });
    expect(m.log()).toEqual([]);
  });

  test("a folder below npm's prefix that can't be written to stops", async () => {
    const m = machine({ setup: (fx) => chmodSync(join(fx, "npm-global/bin"), 0o555) });
    expect((await install(m)).err).toStartWith("npm can't write to its global folder:");
    expect(installs(m)).toEqual([]);
  });

  test("node_modules/.bin above the start folder is not used, also in home", async () => {
    const m = machine({
      setup: (fx) => {
        mkdirSync(join(fx, "node_modules/.bin"), { recursive: true });
        program(join(fx, "node_modules/.bin/npm"), 'echo "stray npm" >> "$STUB_LOG"; exit 9');
      },
      env: (fx) => ({ PATH: `${fx}/node_modules/.bin:${fx}/bin` }),
    });
    expect((await install(m)).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("stray"))).toEqual([]);
  });

  test.skipIf(process.platform !== "darwin").each(Object.entries(SHELLS))("in %s, another letter case doesn't bring the project's programs back", async (_name, shell) => {
    const m = machine({
      cwd: "project",
      setup: (fx) => {
        mkdirSync(join(fx, "project/tools"), { recursive: true });
        program(join(fx, "project/tools/npm"), 'echo "stray npm" >> "$STUB_LOG"; exit 9');
      },
      env: (fx) => ({ PATH: `${fx}/PROJECT/tools:${fx}/bin` }),
    });
    expect((await install(m, ["--yes"], shell)).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("stray"))).toEqual([]);
  });

  test("the system's Node.js version with an epoch is read", async () => {
    const run = await install(machine({ ...linux("ID=debian\n"), stubs: aptCache("2:22.1.0-1") }));
    expect(run.err).toContain("sudo apt install nodejs npm");
  });

  test.each(["1.00.3", "01.0.3", "1.0.03"])("OPUM_VERSION %s has a leading zero", async (version) => {
    expect((await install(machine(env({ OPUM_VERSION: version })))).err).toContain("OPUM_VERSION must be");
  });

  const opumAt = (folders: string[], hasSetup = false): Machine => ({
    setup: (fx) => {
      for (const folder of folders) otherCore(folder, hasSetup).setup!(fx);
    },
    env: (fx) => ({ PATH: [`${fx}/bin`, ...folders.map((folder) => `${fx}/${folder}`)].join(":") }),
  });

  test("another tool's opum that comes first stops, although npm has a Core too", async () => {
    const m = machine(opumAt(["home/Library/pnpm"]));
    core(m, "1.0.2");
    expect((await install(m)).err).toContain("installed with pnpm");
    expect(installs(m)).toEqual([]);
  });

  test("npm's own opum that comes first goes on, whatever comes later", async () => {
    const m = machine(opumAt(["npm-global/bin", "home/Library/pnpm"]));
    core(m, "1.0.2");
    // As npm makes it: a link into its own global folder.
    rmSync(join(m.fx, "npm-global/bin/opum"));
    symlinkSync(join(m.fx, "npm-global/lib/node_modules/@opum-ai/core/bin/opum.cjs"), join(m.fx, "npm-global/bin/opum"));
    chmodSync(join(m.fx, "npm-global/lib/node_modules/@opum-ai/core/bin/opum.cjs"), 0o755);
    expect((await install(m)).code).toBe(0);
    expect(installs(m)).toHaveLength(1);
  });

  const bun = (fx: string) =>
    `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
${bunBin(fx)}
case "$1" in
  --version) echo 1.3.14 ;;
  pm) echo 1.0.3 ;;
  add) for last; do :; done
    ${bunAdd(fx)} ;;
esac`;

  test("a Core under Bun's folder is replaced with Bun, although npm is there", async () => {
    const m = machine({
      stubs: (fx) => ({ bun: bun(fx) }),
      setup: (fx) => {
        const dir = join(fx, "home/.bun/install/global/node_modules/@opum-ai/core");
        mkdirSync(join(dir, "bin"), { recursive: true });
        mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
        writeFileSync(join(dir, "package.json"), `{"version":"1.0.2"}`);
        writeFileSync(join(dir, "bin/opum.cjs"), BUN_CORE);
        chmodSync(join(dir, "bin/opum.cjs"), 0o755);
        symlinkSync("../install/global/node_modules/@opum-ai/core/bin/opum.cjs", join(fx, "home/.bun/bin/opum"));
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/home/.bun/bin` }),
    });
    expect((await install(m)).code).toBe(0);
    expect(installs(m)).toEqual(["bun add -g --ignore-scripts @opum-ai/core@1.0.3 | cwd=/"]);
  });

  test("a foreign opum in Bun's folder without the bun command: npm installs and it stays byte for byte", async () => {
    const m = machine({
      setup: (fx) => {
        mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
        program(join(fx, "home/.bun/bin/opum"), 'echo "foreign $*" >> "$STUB_LOG"; exit 9');
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/home/.bun/bin` }),
    });
    const foreign = readFileSync(join(m.fx, "home/.bun/bin/opum"));
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(installs(m)).toEqual(["npm:/npm-global install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3 | cwd=/"]);
    expect(m.log().filter((line) => line.startsWith("foreign "))).toEqual([]);
    expect(readFileSync(join(m.fx, "home/.bun/bin/opum"))).toEqual(foreign);
  });

  test("Bun's global folder follows XDG_CACHE_HOME", async () => {
    const m = machine({ without: ["npm"], stubs: (fx) => ({ bun: bun(fx).replaceAll(`${fx}/home/.bun`, `${fx}/home/cache/.bun`) }), env: (fx) => ({ XDG_CACHE_HOME: `${fx}/home/cache` }) });
    expect((await install(m)).code).toBe(0);
  });

  test("a healthy Core in Bun's own global folder by BUN_INSTALL_GLOBAL_DIR stays", async () => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
case "$*" in
  --version) echo 1.3.14 ;;
  "pm bin -g") echo "${fx}/home/global" ;;
  pm*) echo 1.0.3 ;;
esac`,
      }),
      setup: (fx) => {
        const dir = join(fx, "home/global/node_modules/@opum-ai/core");
        mkdirSync(join(dir, "bin"), { recursive: true });
        mkdirSync(join(fx, "home/global"), { recursive: true });
        writeFileSync(join(dir, "package.json"), `{"version":"1.0.3"}`);
        writeFileSync(join(dir, "bin/opum.cjs"), BUN_CORE);
        chmodSync(join(dir, "bin/opum.cjs"), 0o755);
        symlinkSync("node_modules/@opum-ai/core/bin/opum.cjs", join(fx, "home/global/opum"));
      },
      env: (fx) => ({ BUN_INSTALL_GLOBAL_DIR: `${fx}/home/global`, PATH: `${fx}/bin:${fx}/home/global` }),
    });
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(installs(m)).toEqual([]);
    expect(m.log().at(-1)).toBe("core setup --yes | tty=false");
  });

  test("a version lookup by Bun that never answers is ended", async () => {
    const m = machine({ without: ["npm"], stubs: () => ({ bun: 'case "$1" in pm) exec /bin/sleep 60 ;; *) echo 1.3.14 ;; esac' }) });
    const started = Date.now();
    const run = await install(m);
    expect(run.err).toBe("Bun could not install Opum Core.\nTo try again, run the same command.\n\nNothing was changed.\n");
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(readdirSync(m.fx).filter((name) => name.startsWith("opum."))).toEqual([]);
  }, 60_000);

  // In home there is no project folder, so only this rule leaves the entry out.
  test("a PATH entry that is the start folder is not used", async () => {
    const m = machine({
      setup: (fx) => program(join(fx, "home/npm"), 'echo "stray npm" >> "$STUB_LOG"; exit 9'),
      env: (fx) => ({ PATH: `${fx}/home:${fx}/bin` }),
    });
    expect((await install(m)).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("stray"))).toEqual([]);
  });

  test("started in home, home's node_modules/.bin is not used", async () => {
    const m = machine({
      setup: (fx) => {
        mkdirSync(join(fx, "home/node_modules/.bin"), { recursive: true });
        program(join(fx, "home/node_modules/.bin/npm"), 'echo "stray npm" >> "$STUB_LOG"; exit 9');
      },
      env: (fx) => ({ PATH: `${fx}/home/node_modules/.bin:${fx}/bin` }),
    });
    expect((await install(m)).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("stray"))).toEqual([]);
  });

  // Volta's npm doesn't put Core into the folder `npm root -g` names.
  test("what Volta installed is started from Volta's own folder", async () => {
    const m = machine({
      stubs: (fx) => ({
        npm: `echo "npm $*" >> "$STUB_LOG"
case "$1" in
  --version) echo 10.9.9 ;;
  view) echo 1.0.3 ;;
  root) echo "${fx}/npm-global/lib/node_modules" ;;
  prefix) echo "${fx}/npm-global" ;;
  install) /bin/mkdir -p "${fx}/home/.volta/bin"
    printf '#!/bin/sh\\ncase $1 in --version) echo 1.0.3 ;; *) echo "volta opum $*" >> "$STUB_LOG" ;; esac\\n' >"${fx}/home/.volta/bin/opum"
    /bin/chmod 755 "${fx}/home/.volta/bin/opum" ;;
esac`,
      }),
    });
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(m.log().at(-1)).toBe("volta opum setup --yes");
  });

  test("--dry-run inside a project refuses as the real run does", async () => {
    const m = machine({ cwd: "project", setup: (fx) => mkdirSync(join(fx, "project"), { recursive: true }), env: (fx) => ({ STUB_ROOT: `${fx}/project/lib` }) });
    expect((await install(m, ["--dry-run"])).err).toContain("global folder lies inside the project folder");
    expect(installs(m)).toEqual([]);
  });

  test("an unknown option is shown without control characters, shortened to 40", async () => {
    const run = await install(machine(), ["--a\u001b\u0007b" + "x".repeat(80)]);
    expect(run.err).toBe(`opum: unknown option "--ab${"x".repeat(36)}". Run opum setup --help.\n`);
  });

  test.each([
    ["once", 1, 0],
    ["every time", 9, 1],
  ])("a version lookup by Bun that fails %s", async (_name, failures, code) => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `${bunBin(fx)}
case "$1" in
  --version) echo 1.3.14 ;;
  pm) echo x >> "${fx}/tries"
    n=0; while read -r line; do n=$((n+1)); done < "${fx}/tries"
    [ "$n" -gt ${failures} ] || { echo "ConnectionRefused" >&2; exit 1; }
    echo 1.0.3 ;;
  add) for last; do :; done
    ${bunAdd(fx)} ;;
esac`,
      }),
    });
    const run = await install(m);
    expect(run.code, run.err).toBe(code);
    expect(readFileSync(join(m.fx, "tries"), "utf8")).toBe("x\nx\n");
    if (code === 1) expect(run.err).toBe("ConnectionRefused\nBun could not install Opum Core. The message above says why.\nTo try again, run the same command.\n\nNothing was changed.\n");
  });

  test("a lookup that fails without a word doesn't point to one", async () => {
    const m = machine({ stubs: (fx) => ({ npm: `case "$1" in root) echo "${fx}/npm-global/lib/node_modules" ;; prefix) echo "${fx}/npm-global" ;; view) exit 1 ;; *) echo 10.9.9 ;; esac` }) });
    expect((await install(m)).err).toBe("npm could not install Opum Core.\nTo try again, run the same command.\n\nNothing was changed.\n");
  });

  test("the same version without its entry file is installed again", async () => {
    const m = machine();
    core(m, "1.0.3");
    rmSync(join(m.fx, "npm-global/lib/node_modules/@opum-ai/core/bin/opum.cjs"));
    expect((await install(m)).code).toBe(0);
    expect(installs(m)).toHaveLength(1);
  });

  test("without a terminal, a folder that can't be written to is named first", async () => {
    const m = machine({ setup: (fx) => chmodSync(join(fx, "npm-global/bin"), 0o555) });
    expect((await install(m, [])).err).toStartWith("npm can't write to its global folder:");
  });

  // npm can end after unpacking and before it makes the command.
  test("a Core without its command is installed again", async () => {
    const m = machine();
    core(m, "1.0.3");
    rmSync(join(m.fx, "npm-global/bin/opum"));
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Installing Opum Core 1.0.3 ...");
    expect(installs(m)).toHaveLength(1);
  });

  test.each(["command", "entry file", "nothing"])("Bun's Core with %s missing", async (missing) => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
${bunBin(fx)}
case "$*" in
  --version) echo 1.3.14 ;;
  "pm bin -g") echo "${fx}/home/.bun/bin" ;;
  pm*) echo 1.0.3 ;;
esac`,
      }),
      setup: (fx) => {
        const dir = join(fx, "home/.bun/install/global/node_modules/@opum-ai/core");
        mkdirSync(join(dir, "bin"), { recursive: true });
        mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
        writeFileSync(join(dir, "package.json"), `{"version":"1.0.3"}`);
        if (missing !== "entry file") {
          writeFileSync(join(dir, "bin/opum.cjs"), BUN_CORE);
          chmodSync(join(dir, "bin/opum.cjs"), 0o755);
        }
        // Bun's command is a link into the package; without the entry file it leads nowhere.
        if (missing !== "command") symlinkSync("../install/global/node_modules/@opum-ai/core/bin/opum.cjs", join(fx, "home/.bun/bin/opum"));
      },
    });
    const run = await install(m);
    if (missing === "nothing") {
      expect(run.code, run.err).toBe(0);
      expect(installs(m)).toEqual([]);
      return;
    }
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      "Opum Core is installed, but it doesn't start. Repairing with Bun also installs your other global Bun packages again. Changes you made inside them are lost.\nTo repair it, run this command, and then this script again:\n  bun add -g --force --ignore-scripts @opum-ai/core@1.0.3\n\nNothing was changed.\n",
    );
    expect(installs(m)).toEqual([]);
    expect(m.log().filter((line) => line.includes("--force"))).toEqual([]);
  });

  const NO_ANSWER = (m: Fixture) =>
    `The command of Opum Core does not answer:\n  ${m.fx}/npm-global/bin/opum\nInstall Core again with:\n  npm install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\nThen run this script again.\n`;

  test.each([
    ["fails", "echo 1.0.3; exit 1"],
    ["hangs", "exec /bin/sleep 60"],
    ["answers no version", "echo hello"],
  ])("a Core whose command %s is installed again", async (_name, command) => {
    const m = machine();
    core(m, "1.0.3");
    program(join(m.fx, "npm-global/bin/opum"), command);
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(installs(m)).toHaveLength(1);
  }, 60_000);

  test.each([
    ["fails", "echo 1.0.3; exit 1"],
    ["hangs", "exec /bin/sleep 60"],
    ["answers another version", "echo 1.0.2"],
  ])("npm reports success and the command %s: not installed", async (_name, command) => {
    const m = machine(env({ STUB_COMMAND: command }));
    const run = await install(m);
    expect(run.err).toBe(NO_ANSWER(m));
    expect(run.code).toBe(1);
    expect(calls(m).filter((line) => line.startsWith("core "))).toEqual([]);
  }, 60_000);

  test("npm reports success and makes no command", async () => {
    const m = machine(env({ STUB_NO_COMMAND: "1" }));
    const run = await install(m);
    expect(run.err).toStartWith(`This file of Opum Core is missing:\n  ${m.fx}/npm-global/bin/opum\n`);
    expect(run.code).toBe(1);
  });

  test("the command gets none of the piped script", async () => {
    const m = machine();
    core(m, "1.0.3");
    program(join(m.fx, "npm-global/bin/opum"), 'if read -r line; then echo "read: $line" >> "$STUB_LOG"; fi; echo 1.0.3');
    expect((await install(m)).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("read:"))).toEqual([]);
  });

  // `curl ... | sh -e` and the like: options of the person's shell change nothing.
  describe.each(Object.entries(SHELLS))("in %s", (_name, shell) => {
    test.each([["-e"], ["-u"], ["-C"]])("started with %s it goes on as without", async (option) => {
      const run = await install(machine(), ["--yes"], [...shell, option]);
      expect(run.code, run.out + run.err).toBe(0);
      expect(run.err).toBe("");
    });
  });

  test("with pipefail set from outside it goes on as without", async () => {
    const run = await install(machine(), ["--yes"], ["/bin/bash", "-o", "pipefail"]);
    expect([run.code, run.err]).toEqual([0, ""]);
  });

  // Bun's lookup is asked again when it fails, and writes its answer to the same file.
  test("with -C a lookup by Bun that fails once is asked again", async () => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `${bunBin(fx)}
case "$1" in
  --version) echo 1.3.14 ;;
  pm) echo x >> "${fx}/tries"
    n=0; while read -r line; do n=$((n+1)); done < "${fx}/tries"
    [ "$n" -gt 1 ] || { echo "ConnectionRefused" >&2; exit 1; }
    echo 1.0.3 ;;
  add) for last; do :; done
    ${bunAdd(fx)} ;;
esac`,
      }),
    });
    const run = await install(m, ["--yes"], [...FIRST, "-C"]);
    expect(run.code, run.err).toBe(0);
  });

  // `docker run --user 1234` gives HOME=/.
  describe.each(Object.entries(SHELLS))("in %s", (_name, shell) => {
    test.each([["/", "/"], ["//", "//"], ["empty", ""], ["unset", undefined]])("HOME %s installs", async (_label, home) => {
      const m = machine();
      if (home === undefined) delete (m.env as Record<string, string | undefined>).HOME;
      else m.env.HOME = home;
      const run = await install(m, ["--yes"], shell);
      expect(run.code, run.err).toBe(0);
      expect(installs(m)).toHaveLength(1);
    });
  });

  test.each(["nowhere", "~", "a/b"])("HOME set to %s ends with a sentence", async (home) => {
    const m = machine({ env: () => ({ HOME: home }) });
    const run = await install(m);
    expect(run.err).toBe(`HOME must be the full path of your home folder. It is "${home}".\n\nNothing was changed.\n`);
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
  }, 20_000);

  test("an npm set to say nothing isn't pointed at for a message", async () => {
    const m = machine({
      stubs: (fx) => ({
        npm: `case "$1 $2" in
  "root -g") echo "${fx}/npm-global/lib/node_modules" ;;
  "prefix -g") echo "${fx}/npm-global" ;;
  "view @opum-ai/core") echo 1.0.3 ;;
  "config get") echo silent ;;
  "install -g") exit 1 ;;
  *) echo 10.9.9 ;;
esac`,
      }),
    });
    const run = await install(m);
    expect(run.err).toBe("npm could not install Opum Core.\nTo try again, run the same command.\n");
    expect(run.code).toBe(1);
  });

  // A deleted folder has no name a script could count on.
  test.each(Object.entries(SHELLS))("in %s, a start folder that is gone ends with a sentence", async (_name, shell) => {
    const m = machine({ cwd: "home/gone", setup: (fx) => mkdirSync(join(fx, "home/gone"), { recursive: true }) });
    await preflight(m, shell);
    const run = await spawn(m, ["/bin/sh", "-c", `export PWD; /bin/rmdir "$PWD" && exec ${shell.join(" ")} -s -- --yes`], m.text);
    expect(run.err).toContain("The folder you are in no longer exists.\nRun the command again from another folder, for example your home folder.\n\nNothing was changed.\n");
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
  });

  // As after `sudo -u` from inside another person's folder: it is there, and can't be looked at.
  test.skipIf(process.getuid?.() === 0).each(Object.entries(SHELLS))("in %s, a start folder below one that can't be searched installs", async (_name, shell) => {
    const m = machine({ cwd: "home/locked/sub", setup: (fx) => mkdirSync(join(fx, "home/locked/sub"), { recursive: true }) });
    await preflight(m, shell);
    const run = await spawn(m, ["/bin/sh", "-c", `export PWD; /bin/chmod 600 .. && exec ${shell.join(" ")} -s -- --yes`], m.text);
    chmodSync(join(m.fx, "home/locked"), 0o755);
    // Core is installed, as before. Setup's own start in such a folder is Node.js's to refuse.
    expect(run.err).not.toContain("no longer exists");
    expect(installs(m)).toHaveLength(1);
  });

  test.each(Object.entries(SHELLS))("in %s, a start folder deleted during the run doesn't hold it", async (_name, shell) => {
    const m = machine({
      cwd: "home/gone",
      setup: (fx) => mkdirSync(join(fx, "home/gone"), { recursive: true }),
      stubs: (fx) => ({ npm: `[ "$1" != view ] || /bin/rmdir "${fx}/home/gone"\n${npmStub(fx, join(fx, "npm-global"))}` }),
    });
    const started = Date.now();
    await install(m, ["--yes"], shell);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(installs(m)).toHaveLength(1);
  });

  test.each(Object.entries(SHELLS))("in %s, the script's temporary folder deleted under it ends the run", async (_name, shell) => {
    const m = machine({ stubs: (fx) => ({ npm: `[ "$1" != view ] || /bin/rm -rf "${fx}"/opum.*\n${npmStub(fx, join(fx, "npm-global"))}` }) });
    const run = await install(m, ["--yes"], shell);
    expect(run.code).toBe(1);
    expect(run.err).toBe("npm could not install Opum Core.\nTo try again, run the same command.\n\nNothing was changed.\n");
    expect(installs(m)).toEqual([]);
  });

  // Another tool's opum that never answers is ended like the script's own.
  const hanging = (folder: string, body: string): Machine => ({
    setup: (fx) => {
      mkdirSync(join(fx, folder), { recursive: true });
      program(join(fx, folder, "opum"), body);
    },
    env: (fx) => ({ PATH: `${fx}/bin:${fx}/${folder}` }),
  });
  const NEVER = (m: Fixture, folder: string, command: string) =>
    `The command of Opum Core does not answer:\n  ${m.fx}/${folder}/opum\nInstall Core again with:\n  ${command}\nThen run this script again.\n\nNothing was changed.\n`;

  test.each([
    ["pnpm", "home/Library/pnpm", "pnpm add -g @opum-ai/core@1.0.3", 'exec /bin/sleep 60'],
    ["Yarn", "home/.yarn/bin", "yarn global add @opum-ai/core@1.0.3", 'case "$1" in --version) echo 1.0.2 ;; *) exec /bin/sleep 60 ;; esac'],
    ["Volta", "home/.volta/bin", "volta install @opum-ai/core@1.0.3", 'exec /bin/sleep 60'],
  ])("an opum of %s that hangs is named, with its command", async (_name, folder, command, body) => {
    const m = machine(hanging(folder, body));
    const run = await install(m);
    expect(run.err).toBe(NEVER(m, folder, command));
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
  }, 80_000);

  // A launcher that waits for a program of its own: both are ended.
  test("what a hanging command started is ended with it", async () => {
    const seconds = `${3000 + Math.floor(Math.random() * 900)}`;
    const m = machine(hanging("home/Library/pnpm", `/bin/sleep ${seconds}\necho 1.0.2`));
    expect((await install(m)).code).toBe(1);
    const running = Bun.spawnSync(["/bin/ps", "-A", "-o", "command="]).stdout.toString();
    expect(running.split("\n").filter((line) => line === `/bin/sleep ${seconds}`)).toEqual([]);
  }, 80_000);

  test("npm's lookup has a limit and one quick retry", async () => {
    const m = machine();
    await install(m);
    expect(m.log().find((line) => line.includes(" view "))).toContain("view @opum-ai/core version --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=500 --fetch-timeout=7000 | cwd=/");
  });
});

/** One row per rule of OCORE-94, named for the rule it holds. */
const newCore = (m: Fixture, version: string) => {
  const dir = join(m.fx, "npm-global/lib/node_modules/@opum-ai/core");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(m.fx, "npm-global/bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), `{"version":"${version}"}`);
  writeFileSync(join(dir, "bin/opum.cjs"), readFileSync(join(fixtures, "core.js")));
  program(join(dir, "bin/opum"), `${/^1\.0\.[0-2]$/.test(version) ? OLD_CORE : ""}echo ${version}`);
  rmSync(join(m.fx, "npm-global/bin/opum"), { force: true });
  symlinkSync("../lib/node_modules/@opum-ai/core/bin/opum", join(m.fx, "npm-global/bin/opum"));
};
const newHeader = (m: Fixture) => `Using npm 11.21.3 at ${m.fx}/bin/npm\nIts global folder is ${m.fx}/npm-global/lib/node_modules\n`;
const REGISTRY_OLD = "npm's registry offers Opum Core 1.0.2, and this script needs 1.0.3 or newer.\nIf you use a registry of your own, it may not have the new version yet.";
/** Every call except the ones that only ask: the same rule the other describes use. */
const newCalls = (m: Fixture) => m.log().filter((line) => !/ (--version|root|prefix|view|pm) /.test(`${line.split(" | ")[0]} `));

describe.skipIf(!posixHost).concurrent("install.sh takes care of what is already there (OCORE-94)", () => {
  test("a registry answer below 1.0.3 stops before anything changes", async () => {
    const m = machine({ env: () => ({ STUB_LATEST: "1.0.2" }) });
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.out).toBe(newHeader(m));
    expect(run.err).toBe(`${REGISTRY_OLD}${NOTHING}`);
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("an installed 1.0.2 stops too when the registry answers 1.0.2: that Core has no setup", async () => {
    const m = machine({ env: () => ({ STUB_LATEST: "1.0.2" }) });
    newCore(m, "1.0.2");
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.err).toBe(`${REGISTRY_OLD}${NOTHING}`);
    expect(run.code).toBe(1);
    expect(newCalls(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("an installed 1.0.3 stays when the registry answers 1.0.2", async () => {
    const m = machine({ env: () => ({ STUB_LATEST: "1.0.2" }) });
    newCore(m, "1.0.3");
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.out).toBe(`${newHeader(m)}Opum Core 1.0.3 is already installed.\n`);
    expect(newCalls(m)).toEqual(["core setup --yes | tty=false"]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("an installed 1.0.4 stays when the registry answers 1.0.3", async () => {
    const m = machine();
    newCore(m, "1.0.4");
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.out).toBe(`${newHeader(m)}Opum Core 1.0.4 is already installed.\n`);
    expect(newCalls(m)).toEqual(["core setup --yes | tty=false"]);
    expect(installs(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("a Core whose setup doesn't start is installed again", async () => {
    const m = machine();
    newCore(m, "1.0.3");
    program(join(m.fx, "npm-global/bin/opum"), 'case "$*" in "--version") echo 1.0.3 ;; *) exit 6 ;; esac');
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toBe(`${newHeader(m)}Installing Opum Core 1.0.3 ...\n`);
    expect(installs(m)).toHaveLength(1);
    expect(newCalls(m).at(-1)).toBe("core setup --yes | tty=false");
  });

  test("a Core installed again whose setup still doesn't start is named", async () => {
    const m = machine({ env: () => ({ STUB_COMMAND: 'case "$*" in "--version") echo 1.0.3 ;; *) exit 6 ;; esac' }) });
    const run = await install(m);
    expect(run.err).toBe(
      `The command of Opum Core does not answer:\n  ${m.fx}/npm-global/bin/opum\nInstall Core again with:\n  npm install -g --no-force --ignore-scripts @opum-ai/core@1.0.3\nThen run this script again.\n`,
    );
    expect(run.code).toBe(1);
  });

  const NPM_FOREIGN = (path: string) =>
    `Another program named opum is already there:\n  ${path}\nnpm would remove it, so nothing was changed.\nMove or rename it, then run this again.\n`;

  test.each([{}, { npm_config_force: "true" }, { NPM_CONFIG_FORCE: "true" }])("npm never overwrites a foreign opum, whatever its settings say: %j", async (settings) => {
    const m = machine({
      env: () => settings,
      setup: (fx) => program(join(fx, "npm-global/bin/opum"), 'printf "foreign command\\n"'),
    });
    const foreign = join(m.fx, "npm-global/bin/opum");
    const before = readFileSync(foreign);
    const run = await install(m);
    expect(run.code).toBe(1);
    expect(run.err).toBe(NPM_FOREIGN(foreign));
    expect(run.out).toBe("");
    expect(readFileSync(foreign)).toEqual(before);
    expect(installs(m)).toEqual([]);
  });

  describe("OCORE-98 stops before npm would replace another program's command", () => {
    const kinds: [string, (fx: string, path: string) => void][] = [
      ["a foreign file", (fx, path) => program(path, 'echo foreign-ran >> "$STUB_LOG"; exit 9')],
      ["a foreign link", (fx, path) => {
        mkdirSync(join(fx, "home"), { recursive: true });
        program(join(fx, "home/foreign-target"), 'echo foreign-ran >> "$STUB_LOG"; exit 9');
        symlinkSync("../../home/foreign-target", path);
      }],
      ["a broken link elsewhere", (fx, path) => symlinkSync("../../home/nowhere", path)],
      ["a folder with a file in it", (fx, path) => {
        mkdirSync(path);
        program(join(path, "keep"), 'echo foreign-ran >> "$STUB_LOG"; exit 9');
      }],
    ];

    for (const installed of [false, true]) {
      test.each(kinds)(`${installed ? "with Core installed" : "without Core"}: %s`, async (_name, make) => {
        const m = machine({
          setup: (fx) => {
            if (installed) core({ fx }, "1.0.2");
            const path = join(fx, "npm-global/bin/opum");
            rmSync(path, { recursive: true, force: true });
            make(fx, path);
          },
        });
        const foreign = join(m.fx, "npm-global/bin/opum");
        const before = folders(m.fx);
        const bytes = lstatSync(foreign).isFile() ? readFileSync(foreign) : null;
        const run = await install(m);
        expect(run.code).toBe(1);
        expect(run.err).toBe(NPM_FOREIGN(foreign));
        expect(installs(m)).toEqual([]);
        expect(m.log().filter((line) => line.includes("foreign-ran"))).toEqual([]);
        expect(folders(m.fx)).toEqual(before);
        if (bytes) expect(readFileSync(foreign)).toEqual(bytes);
      });
    }

    test("--dry-run stops for a foreign command too", async () => {
      const m = machine({ setup: (fx) => program(join(fx, "npm-global/bin/opum"), 'printf "foreign command\\n"') });
      const foreign = join(m.fx, "npm-global/bin/opum");
      const before = folders(m.fx);
      const run = await install(m, ["--dry-run"]);
      expect(run.code).toBe(1);
      expect(run.err).toBe(NPM_FOREIGN(foreign));
      expect(installs(m)).toEqual([]);
      expect(folders(m.fx)).toEqual(before);
    });

    test.each([{}, { npm_config_force: "true" }, { NPM_CONFIG_FORCE: "true" }])("a normal update from an older version works through a link into Core, never with force: %j", async (settings) => {
      const m = machine({ env: () => ({ ...settings, STUB_FORCE_LOG: "1" }) });
      core(m, "1.0.2");
      const run = await install(m);
      expect(run.code, run.err).toBe(0);
      expect(installs(m)).toHaveLength(1);
      expect(installs(m)[0]).toContain(" --no-force ");
      expect(m.log()).toContain("force=false");
      expect(calls(m).at(-1)).toBe("core setup --yes | tty=false");
    });

    test("a link into Core whose command file is gone is repaired", async () => {
      const m = machine();
      core(m, "1.0.2");
      rmSync(join(m.fx, "npm-global/lib/node_modules/@opum-ai/core/bin/opum"));
      expect(lstatSync(join(m.fx, "npm-global/bin/opum")).isSymbolicLink()).toBe(true);
      const run = await install(m);
      expect(run.code, run.err).toBe(0);
      expect(installs(m)).toHaveLength(1);
      expect(calls(m).at(-1)).toBe("core setup --yes | tty=false");
    });

    test("a prefix reached through a symbolic link with a space in its name works", async () => {
      const link = "npm link";
      const m = machine({
        stubs: (fx) => ({ npm: npmStub(fx, join(fx, link)) }),
        setup: (fx) => {
          core({ fx }, "1.0.2");
          symlinkSync("npm-global", join(fx, link));
        },
      });
      const run = await install(m);
      expect(run.code, run.err).toBe(0);
      expect(installs(m)).toHaveLength(1);
      expect(calls(m).at(-1)).toBe("core setup --yes | tty=false");
    });

    test("without readlink, ls -ld still tells npm's own link from another", async () => {
      const m = machine({ without: ["readlink"] });
      core(m, "1.0.2");
      const run = await install(m);
      expect(run.code, run.err).toBe(0);
      expect(installs(m)).toHaveLength(1);
    });
  });

  const REPAIR =
    "Opum Core is installed, but it doesn't start. Repairing with Bun also installs your other global Bun packages again. Changes you made inside them are lost.\nTo repair it, run this command, and then this script again:\n  bun add -g --force --ignore-scripts @opum-ai/core@1.0.3\n\nNothing was changed.\n";

  test("a broken Core with Bun stops: the repair is the person's, and nothing was changed", async () => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
${bunBin(fx)}
case "$*" in
  --version) echo 1.3.14 ;;
  "pm bin -g") echo "${fx}/home/.bun/bin" ;;
  pm*) echo 1.0.3 ;;
esac`,
      }),
      setup: (fx) => {
        const dir = join(fx, "home/.bun/install/global/node_modules/@opum-ai/core");
        mkdirSync(join(dir, "bin"), { recursive: true });
        mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
        writeFileSync(join(dir, "package.json"), `{"version":"1.0.3"}`);
        writeFileSync(join(dir, "bin/opum.cjs"), "not javascript (");
        chmodSync(join(dir, "bin/opum.cjs"), 0o755);
        symlinkSync("../install/global/node_modules/@opum-ai/core/bin/opum.cjs", join(fx, "home/.bun/bin/opum"));
      },
    });
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.code).toBe(1);
    expect(run.err).toBe(REPAIR);
    expect(installs(m)).toEqual([]);
    expect(m.log().filter((line) => line.includes("--force"))).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("a foreign opum in Bun's folder stops the Bun install before anything changes", async () => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
${bunBin(fx)}
case "$*" in
  --version) echo 1.3.14 ;;
  "pm bin -g") echo "${fx}/home/.bun/bin" ;;
  pm*) echo 1.0.3 ;;
esac`,
      }),
      setup: (fx) => {
        mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
        program(join(fx, "home/.bun/bin/opum"), 'echo "foreign $*" >> "$STUB_LOG"; exit 9');
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/home/.bun/bin` }),
    });
    const foreign = join(m.fx, "home/.bun/bin/opum");
    const bytes = readFileSync(foreign);
    const before = folders(m.fx);
    const run = await install(m);
    expect(run.err).toBe(
      `Another program named opum is already there:\n  ${foreign}\nOpum Core can't be installed beside it with Bun.\n\nNothing was changed.\n`,
    );
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
    expect(m.log().filter((line) => line.startsWith("foreign "))).toEqual([]);
    expect(readFileSync(foreign)).toEqual(bytes);
    expect(folders(m.fx)).toEqual(before);
  });

  // OCORE-97. After Bun refused once, the package folder of Core is there:
  // the foreign program is never taken for ours, never started, and Bun's
  // folders change nothing.
  test.each([["without npm", { without: ["npm"] }], ["with npm", {}]] as [string, Machine][])(
    "a foreign opum beside the package folder of Core in Bun's folder, %s on the machine",
    async (_name, options) => {
      const m = machine({
        ...options,
        stubs: (fx) => ({
          bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
${bunBin(fx)}
case "$*" in
  --version) echo 1.3.14 ;;
  "pm bin -g") echo "${fx}/home/.bun/bin" ;;
  pm*) echo 1.0.3 ;;
esac`,
        }),
        setup: (fx) => {
          const dir = join(fx, "home/.bun/install/global/node_modules/@opum-ai/core");
          mkdirSync(join(dir, "bin"), { recursive: true });
          mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
          writeFileSync(join(dir, "package.json"), `{"version":"1.0.3"}`);
          writeFileSync(join(dir, "bin/opum.cjs"), BUN_CORE);
          program(join(fx, "home/.bun/bin/opum"), 'echo "foreign $*" >> "$STUB_LOG"; exit 9');
        },
        env: (fx) => ({ PATH: `${fx}/bin:${fx}/home/.bun/bin` }),
      });
      const foreign = join(m.fx, "home/.bun/bin/opum");
      const bytes = readFileSync(foreign);
      const before = folders(m.fx);
      const run = await install(m);
      expect(m.log().filter((line) => line.startsWith("foreign "))).toEqual([]);
      expect(m.log().filter((line) => line.startsWith("bun "))).toEqual([]);
      expect(readFileSync(foreign)).toEqual(bytes);
      expect(folders(m.fx).filter((entry) => entry.startsWith("home/"))).toEqual(before.filter((entry) => entry.startsWith("home/")));
      if (options.without?.includes("npm")) {
        expect(run.err).toBe(
          `Another program named opum is already there:\n  ${foreign}\nOpum Core can't be installed beside it with Bun.\n\nNothing was changed.\n`,
        );
        expect(run.code).toBe(1);
        expect(installs(m)).toEqual([]);
      } else {
        expect(run.code, run.err).toBe(0);
        expect(installs(m)).toEqual([`npm:/npm-global install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3 | cwd=/`]);
      }
    },
  );

  test("bun is not chosen because of a foreign opum in its folder, and never asked", async () => {
    const m = machine({
      stubs: (fx) => ({ bun: 'echo "bun $*" >> "$STUB_LOG"; exit 9' }),
      setup: (fx) => {
        mkdirSync(join(fx, "home/.bun/bin"), { recursive: true });
        program(join(fx, "home/.bun/bin/opum"), 'echo "foreign $*" >> "$STUB_LOG"; exit 9');
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/home/.bun/bin` }),
    });
    const run = await install(m);
    expect(run.code, run.err).toBe(0);
    expect(installs(m)).toEqual(["npm:/npm-global install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 @opum-ai/core@1.0.3 | cwd=/"]);
    expect(m.log().filter((line) => line.startsWith("bun ") || line.startsWith("foreign "))).toEqual([]);
  });

  test("--dry-run writes nothing, also where npm's folder can't be written to", async () => {
    expect(process.getuid?.()).not.toBe(0);
    const m = machine({ setup: (fx) => chmodSync(join(fx, "npm-global/lib/node_modules"), 0o555) });
    const before = folders(m.fx);
    const run = await install(m, ["--dry-run"]);
    expect(run.code).toBe(1);
    expect(run.err).toStartWith("npm can't write to its global folder:");
    expect(folders(m.fx)).toEqual(before);
  });
});

// S5. The script comes through a pipe; setup reads what a person types on the terminal.
describe.skipIf(!posixHost).concurrent("install.sh in a terminal", () => {
  // The outer shell stands for the person's own, which Ctrl-C doesn't end.
  const onTerminal = async (m: Fixture, shell: string[], steps: string[]) => {
    await preflight(m, shell);
    // Behind a closed terminal the guard must not end what is left, or the test couldn't see it.
    const env = steps.some((step) => step.endsWith("=@close")) ? { ...m.env, GUARD_KEEP: "1" } : m.env;
    writeFileSync(join(m.fx, "install.sh"), m.text);
    const python = Bun.which("python3")!;
    return spawn(
      m,
      [python, join(fixtures, "pty-run.py"), ...steps, "--", ...guarded(["/bin/sh", "-c", `trap : INT; /bin/cat "$0" | ${shell.join(" ")}`, join(m.fx, "install.sh")], 40)],
      "",
      env,
    );
  };

  test.each(Object.entries(SHELLS))("typed answers reach setup in %s", async (_name, shell) => {
    const m = machine({ env: () => ({ STUB_ASK: "1" }) });
    const run = await onTerminal(m, shell, ["first? =yes\\r", "second? =no\\r"]);
    expect(run.code, run.out).toBe(0);
    expect(calls(m).slice(-2)).toEqual(["core setup | tty=true", "answers yes,no"]);
  });

  test("a terminal for questions needs the output to be one too", async () => {
    const m = machine();
    await preflight(m, FIRST);
    writeFileSync(join(m.fx, "install.sh"), m.text);
    const python = Bun.which("python3")!;
    const run = await spawn(m, [python, join(fixtures, "pty-run.py"), "--", ...guarded(["/bin/sh", "-c", `/bin/cat "$0" | ${FIRST.join(" ")} > "$0.out"`, join(m.fx, "install.sh")], 40)], "");
    expect(run.out).toContain("There is no terminal here");
    expect(run.code).toBe(1);
  });

  test.each(Object.entries(SHELLS))("Ctrl-C while setup works: %s waits too and returns 130", async (_name, shell) => {
    const m = machine({ env: () => ({ STUB_WORK: "1" }) });
    const run = await onTerminal(m, shell, ["working=\\x03"]);
    expect(run.out).toContain("Stopped.");
    expect(run.code, run.out).toBe(130);
  });

  test.each(Object.entries(SHELLS))("Ctrl-C while npm installs: %s says what helps and returns 130", async (_name, shell) => {
    const m = machine({
      stubs: (fx) => ({
        npm: `case "$1" in
  root) echo "${fx}/npm-global/lib/node_modules" ;;
  prefix) echo "${fx}/npm-global" ;;
  view) echo 1.0.3 ;;
  install) echo "installing="; exec /bin/sleep 30 ;;
  *) echo 10.9.9 ;;
esac`,
      }),
    });
    const run = await onTerminal(m, shell, ["installing=\x03"]);
    expect(run.out).toContain("The install was stopped. If Opum Core does not start, run the same command again.");
    expect(run.out).not.toContain("could not install");
    expect(run.code, run.out).toBe(130);
  });

  // The terminal closes: the script and everything it started end by themselves.
  describe.each(Object.entries(SHELLS))("closing the terminal ends everything of %s", (_name, shell) => {
    const npm = (fx: string, at: string) => `case "$1 $2" in
  "root -g") echo "${fx}/npm-global/lib/node_modules" ;;
  "prefix -g") echo "${fx}/npm-global" ;;
  "view @opum-ai/core") if [ ${at} = view ]; then echo "waiting=" >/dev/tty; exec /bin/sleep 30; fi; echo 1.0.3 ;;
  "install -g") echo "waiting="; exec /bin/sleep 30 ;;
  *) echo 10.9.9 ;;
esac`;
    const closed = async (options: Machine, expected: string) => {
      const m = machine(options);
      const run = await onTerminal(m, shell, [`${expected}=@close`]);
      expect(run.out).toMatch(/left: \[\] after [0-4]\./);
    };
    test.each(["view", "install"])("while npm does %s", async (at) => {
      await closed({ stubs: (fx) => ({ npm: npm(fx, at) }) }, "waiting");
    });
    test("while Bun looks up the version", async () => {
      await closed({ without: ["npm"], stubs: () => ({ bun: 'case "$1" in pm) echo "waiting=" >/dev/tty; exec /bin/sleep 30 ;; *) echo 1.3.14 ;; esac' }) }, "waiting");
    });
    test("while the installed command is asked for its version", async () => {
      const m = machine();
      core(m, "1.0.3");
      program(join(m.fx, "npm-global/bin/opum"), 'echo "waiting=" >/dev/tty; exec /bin/sleep 30');
      const run = await onTerminal(m, shell, ["waiting=@close"]);
      expect(run.out).toMatch(/left: \[\] after [0-4]\./);
    });
    test("at a question of setup", async () => {
      await closed({ env: () => ({ STUB_ASK: "1" }) }, "first? ");
    });
  });

  test.each(Object.entries(SHELLS))("Ctrl-C at a question: %s waits for setup's last words and returns 130", async (_name, shell) => {
    const m = machine({ env: () => ({ STUB_ASK: "1" }) });
    const run = await onTerminal(m, shell, ["first? =\\x03"]);
    expect(run.out).toContain("Stopped.");
    expect(run.code).toBe(130);
  });
});

describe("the text of install.sh", () => {
  const lines = script.split("\n").slice(0, -1);
  const start = lines.findIndex((line) => line.includes("--- texts ---"));
  const end = lines.findIndex((line) => line.includes("--- end of texts ---"));
  const code = [...lines.slice(0, start), ...lines.slice(end)].filter((line) => !line.trim().startsWith("#"));

  test("is ASCII, and the call is inside the group that ends the file", async () => {
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(script)).toBe(true);
    expect(lines.slice(-2)).toEqual(['opum_install "$@"', "}"]);
  });

  // zsh holds `modules`, `path`, `status` and others: every variable has the script's prefix.
  test("sets only variables that start with opum_", async () => {
    // Quoted text, also a program over several lines, is not the shell's own.
    const shellCode = code.join("\n").replaceAll("$opum_name's", "$opum_name").replace(/'[^']*'/g, "''");
    const set = [...shellCode.matchAll(/(?:^[ \t]*|[;&|()][ \t]*|\bfor )([A-Za-z_]\w*)(?:=(?![=\s])| in "\$)/gm)].map((match) => match[1]!);
    expect(set.length).toBeGreaterThan(20);
    // PATH is the one the script cleans; CDPATH is emptied for one cd; npm_config_force
    // is npm's own, given for one call.
    expect(set.filter((name) => !name.startsWith("opum_") && name !== "PATH" && name !== "CDPATH" && name !== "npm_config_force")).toEqual([]);
  });

  // S16. Only a text may name such a command.
  test("outside the texts, runs no sudo, removes nothing, edits no profile and fetches nothing", async () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const forbidden = /(^|[\s;&|("'])(sudo|su|doas|rm|rmdir|unlink|curl|wget)([\s;&|)"']|$)|\.(bashrc|zshrc|zshenv|profile|bash_profile)\b|>>/;
    // The system's own package command for Git and Node.js is a string for a text, not a command.
    // The only removals: the script's own temporary folders, file by file.
    const own = ['rm -f "$opum_dir/package.json" "$opum_dir/answer" "$opum_dir/errors" && rmdir "$opum_dir" 2>/dev/null', 'rm -f "$opum_dir/answer" "$opum_dir/errors" && rmdir "$opum_dir" 2>/dev/null'];
    expect(code.map((line) => line.trim()).filter((line) => own.includes(line))).toHaveLength(4);
    const commands = code.filter((line) => !own.includes(line.trim())).map((line) => line.replace(/opum_command='sudo (apt|dnf|pacman|zypper) [A-Za-z -]+'/, ""));
    expect(commands.filter((line) => forbidden.test(line))).toEqual([]);
  });
});

// OCORE-102: the candidate of 1.0.3 was red because release.yml ran the suite on a machine without zsh.
test("every job that runs the whole test suite installs the shells first, under the same condition", () => {
  const folder = join(root, ".github/workflows");
  const suites: string[] = [];
  for (const file of readdirSync(folder)) {
    const { jobs } = Bun.YAML.parse(readFileSync(join(folder, file), "utf8")) as {
      jobs: Record<string, { steps?: { run?: string; if?: string }[] }>;
    };
    for (const [name, { steps = [] }] of Object.entries(jobs)) {
      const suite = steps.findIndex((step) => /^\s*bun (run )?test\s*$/m.test(step.run ?? ""));
      if (suite < 0) continue;
      suites.push(`${file} ${name}`);
      const shells = steps.findIndex((step) => step.run === "sudo apt-get update\nsudo apt-get install -y zsh busybox\n");
      expect({ file, name, before: shells >= 0 && shells < suite, if: steps[shells]?.if }).toEqual({ file, name, before: true, if: steps[suite]!.if });
    }
  }
  expect(suites.sort()).toEqual(["ci.yml source-gates", "release.yml candidate", "release.yml package"]);
});

test("CI runs the script's checks in jobs that are already required", async () => {
  const ci = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { steps: { run?: string; if?: string }[] }>;
  };
  const runs = (job: string) => ci.jobs[job]!.steps.map((step) => `${step.if ?? "always"}: ${step.run ?? ""}`);
  expect(runs("source-gates").some((run) => run.startsWith("always: ") && run.includes("apt-get install -y zsh busybox"))).toBe(true);
  expect(runs("source-gates").some((run) => run.startsWith("always: shellcheck install/install.sh"))).toBe(true);
  expect(runs("source-gates").some((run) => run.startsWith("always: docker run --rm --user node ") && run.includes("/check.sh"))).toBe(true);
  expect(runs("source-gates")).toContain("always: bun test");
  expect(runs("node-smoke")).toContain("runner.os == 'macOS': bun test ./test/install-sh.test.ts");
});
