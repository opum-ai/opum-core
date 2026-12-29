/**
 * install/install.sh (OCORE-83). Every run has a built environment: PATH holds only stand-ins and
 * HOME and ZDOTDIR are a temporary folder, so no run can reach the real npm, Bun or a login. Before
 * a shell runs the script, it is asked which npm it sees and where that npm installs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "..");
const script = readFileSync(join(root, "install/install.sh"), "utf8");
const fixtures = join(__dirname, "fixtures/installer");
const posixHost = process.platform !== "win32";

/** The shells the script must work in. A missing one fails its tests; none is skipped. */
const SHELLS: Record<string, string[]> =
  process.platform === "darwin"
    ? { dash: ["/bin/dash"], "bash 3.2": ["/bin/bash"], zsh: ["/bin/zsh"], sh: ["/bin/sh"] }
    : {
        dash: ["/usr/bin/dash"],
        bash: ["/usr/bin/bash"],
        zsh: [Bun.which("zsh") ?? "zsh"],
        busybox: [Bun.which("busybox") ?? "busybox", "sh"],
      };
const FIRST = Object.values(SHELLS)[0]!;

const made: string[] = [];
afterAll(() => {
  for (const dir of made) {
    Bun.spawnSync(["/bin/chmod", "-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

const program = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

/** An npm stand-in that installs into `prefix` and records every call with its folder. */
const npmStub = (fx: string, prefix: string) => `
echo "npm:${prefix.slice(fx.length)} $* | cwd=$PWD" >> "$STUB_LOG"
case "$1 $2" in
  "--version ") echo 11.21.3 ;;
  "root -g") if [ -n "$STUB_ROOT_FAIL" ]; then exit 1; fi; printf '%b\\n' "\${STUB_ROOT-${prefix}/lib/node_modules}" ;;
  "prefix -g") if [ -n "$STUB_PREFIX_FAIL" ]; then exit 1; fi; echo "\${STUB_PREFIX-${prefix}}" ;;
  "view @opum-ai/core") if [ -n "$STUB_VIEW_FAIL" ]; then exit 1; fi; printf '%b\\n' "\${STUB_LATEST-1.0.3}" ;;
  "install -g")
    if [ -n "$STUB_FAIL" ]; then echo "npm error boom" >&2; exit 1; fi
    core="${prefix}/lib/node_modules/@opum-ai/core"
    /bin/mkdir -p "$core/bin"
    printf '{"version":"%s"}' "\${4##*@}" > "$core/package.json"
    if [ -n "$STUB_BROKEN" ]; then echo 'not javascript (' > "$core/bin/opum.cjs"
    elif [ -z "$STUB_NO_ENTRY" ]; then /bin/cp "${fixtures}/core.js" "$core/bin/opum.cjs"; fi ;;
esac`;

interface Machine {
  /** Stand-ins taken away, or added or replaced by their shell text. */
  without?: string[];
  stubs?: (fx: string) => Record<string, string>;
  env?: (fx: string) => Record<string, string>;
  osRelease?: string;
  setup?: (fx: string) => void;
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
  const stubs: Record<string, string> = {
    uname: 'echo "${STUB_UNAME-Linux}"',
    id: 'echo "${STUB_UID-501}"',
    node: `exec "${node}" --require "${fixtures}/fake-node.js" "$@"`,
    npm: npmStub(fx, join(fx, "npm-global")),
    git: "exit 0",
    mktemp: 'exec /usr/bin/mktemp "$@"',
    ...options.stubs?.(fx),
  };
  for (const [name, body] of Object.entries(stubs))
    if (!options.without?.includes(name)) program(join(fx, "bin", name), body);
  writeFileSync(join(fx, "os-release"), options.osRelease ?? "ID=debian\n");
  writeFileSync(join(fx, "log"), "");
  options.setup?.(fx);
  // Two paths a test can't fake through PATH are pointed into the temporary folder.
  const text = script.replaceAll("/etc/os-release", `${fx}/os-release`).replaceAll("/usr/bin/git", `${fx}/bin/git`);
  const env = { PATH: `${fx}/bin`, HOME: `${fx}/home`, ZDOTDIR: `${fx}/home`, STUB_LOG: `${fx}/log`, TMPDIR: fx, ...options.env?.(fx) };
  return { fx, env, text, cwd: join(fx, options.cwd ?? "home"), log: () => readFileSync(join(fx, "log"), "utf8").split("\n").filter(Boolean) };
}
type Fixture = ReturnType<typeof machine>;

/** Every file and folder of the home and the npm folders, with its content. */
function folders(fx: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(fx, dir)).flatMap((name) => {
      const path = `${dir}/${name}`;
      if (statSync(join(fx, path)).isDirectory()) return [path, ...walk(path)];
      return [`${path} ${createHash("sha256").update(readFileSync(join(fx, path))).digest("hex")}`];
    });
  return readdirSync(fx)
    .filter((name) => name === "home" || name.startsWith("npm"))
    .flatMap(walk)
    .sort();
}

function spawn(m: Fixture, argv: string[], input: string, env: Record<string, string> = m.env) {
  const run = Bun.spawnSync(argv, { env, cwd: m.cwd, stdin: Buffer.from(input) });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

const checked = new Set<string>();
/** Fails unless this shell, with this environment, sees only stand-ins and temporary folders. */
function preflight(m: Fixture, shell: string[]) {
  const seen = spawn(m, [...shell, "-c", "command -v npm; npm root -g; command -v bun; true"], "", Object.fromEntries(Object.entries(m.env).filter(([name]) => !name.startsWith("STUB_ROOT")))).out;
  const lines = seen.split("\n").filter(Boolean);
  for (const line of lines) expect(line.startsWith(`${m.fx}/`), `${shell.join(" ")} sees ${line}`).toBe(true);
  writeFileSync(join(m.fx, "log"), "");
  if (!checked.has(shell[0]!)) {
    checked.add(shell[0]!);
    console.log(`preflight ${shell.join(" ")}: npm ${lines[0]?.slice(m.fx.length)}, global ${lines[1]?.slice(m.fx.length)}`);
  }
}

/** The script through a pipe, as `curl ... | sh -s -- <args>` gives it. */
function install(m: Fixture, args: string[] = ["--yes"], shell = FIRST, text = m.text) {
  if (m.env.PATH.startsWith(m.fx) && Bun.which("npm", { PATH: m.env.PATH })) preflight(m, shell);
  return spawn(m, [...shell, "-s", "--", ...args], text);
}

const CUT_ARGS = ["--yes", "--products", "none"];
const recording: Machine = { stubs: () => ({ uname: 'echo "ran $STUB_CUT" >> "$STUB_LOG"; echo Linux' }) };

/** Gives a shell each prefix of `text` of at least `from` characters; returns the lengths that ran. */
async function cutsThatRan(m: Fixture, shell: string[], text: string, from: number): Promise<number[]> {
  let next = from;
  const worker = async () => {
    while (next < text.length + 1) {
      const length = next++;
      if (length === text.length) continue;
      await Bun.spawn([...shell, "-s", "--", ...CUT_ARGS], {
        env: { ...m.env, STUB_CUT: String(length) },
        cwd: m.cwd,
        stdin: Buffer.from(text.slice(0, length)),
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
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
  ["no Node.js, macOS with Homebrew", { without: ["node"], env: darwin, stubs: () => ({ brew: "exit 0" }) }, `${NO_NODE}\nInstall it with:\n  brew install node\n${NEW_TERMINAL}`],
  ["no Node.js, macOS without Homebrew", { without: ["node"], env: darwin }, `${NO_NODE}\n${PAGE}`],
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

describe.skipIf(!posixHost)("install.sh stops and changes nothing (S3, S6)", () => {
  test.each(STOPS.map(([name, options, text, args = ["--yes"]]) => [name, options, text, args] as const))("%s", (_name, options, text, args) => {
    const m = machine(options);
    const before = folders(m.fx);
    const run = install(m, args);
    expect(run.err).toBe(`${text}${NOTHING}`);
    expect(run.out).toBe("");
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  // S4. Root writes anywhere, so this row needs a normal user; CI runs as one.
  test("an npm folder that isn't writable stops before the install", () => {
    expect(process.getuid?.()).not.toBe(0);
    const m = machine();
    chmodSync(join(m.fx, "npm-global/lib/node_modules"), 0o555);
    const before = folders(m.fx);
    const run = install(m);
    expect(run.err).toBe(
      `npm can't write to its global folder:\n  ${m.fx}/npm-global/lib/node_modules\nGive npm a folder of your own:\n${OWN_FOLDER}\nOr install Node.js with a version manager such as nvm or fnm.\nThen run the Opum command again.${NOTHING}`,
    );
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });
});

const calls = (m: Fixture) => m.log().filter((line) => !/ (--version|root|prefix|view|pm) /.test(`${line.split(" | ")[0]} `));
const core = (m: Fixture, version: string) => {
  const dir = join(m.fx, "npm-global/lib/node_modules/@opum-ai/core");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), `{"version":"${version}"}`);
  writeFileSync(join(dir, "bin/opum.cjs"), readFileSync(join(fixtures, "core.js")));
};
const header = (m: Fixture) => `Using npm 11.21.3 at ${m.fx}/bin/npm\nIts global folder is ${m.fx}/npm-global/lib/node_modules\n`;

describe.skipIf(!posixHost)("install.sh installs and starts setup", () => {
  // The control of the cut test: the whole script does call npm, and does change a folder.
  test.each(Object.entries(SHELLS))("the whole script in %s", (_name, shell) => {
    const m = machine();
    const before = folders(m.fx);
    const run = install(m, ["--yes", "--products", "tasks,context"], shell);
    expect(run).toEqual({ code: 0, out: `${header(m)}Installing Opum Core 1.0.3 ...\n`, err: "" });
    expect(calls(m)).toEqual([
      "npm:/npm-global install -g --ignore-scripts @opum-ai/core@1.0.3 | cwd=/",
      "core setup --yes --products tasks,context | tty=false",
    ]);
    // Every call of npm is made from the root folder, so no project's .npmrc is read.
    expect(m.log().filter((line) => line.startsWith("npm:") && !line.endsWith("| cwd=/"))).toEqual([]);
    expect(folders(m.fx)).not.toEqual(before);
  });

  // Every prefix of the script, character by character, each in a shell of its own.
  test.each(Object.entries(SHELLS))("cut after every character in %s runs nothing (S2)", async (name, shell) => {
    const m = machine(recording);
    preflight(m, shell);
    const before = folders(m.fx);
    // A cut that loses only the final newline is the complete script: it runs, with all options.
    const ran = await cutsThatRan(m, shell, m.text, 1);
    expect(ran, `${name}: a cut script ran something`).toEqual([m.text.length - 1]);
    expect(calls(m).at(-1)).toBe(`core setup ${CUT_ARGS.join(" ")} | tty=false`);
    expect(folders(m.fx)).not.toEqual(before);
  }, 600_000);

  // The control: with the call outside a group, a cut name of the function runs without its options.
  test.each(Object.entries(SHELLS))("the cut test catches a call that stands alone, in %s", async (_name, shell) => {
    const m = machine(recording);
    preflight(m, shell);
    const alone = m.text.replace("\n{\nopum_install() {", "\nopum_install() {").replace(/\n}\n$/, "\n");
    expect(alone.endsWith('\n}\n\nopum_install "$@"\n')).toBe(true);
    const ran = await cutsThatRan(m, shell, alone, alone.lastIndexOf("\n}\n"));
    // Cut after the bare name, the whole script ran, and no option arrived.
    expect(ran).toContain(alone.lastIndexOf("\nopum_install") + "\nopum_install".length);
  }, 120_000);

  test("another version is replaced, the same one is left alone", () => {
    const older = machine();
    core(older, "1.0.2");
    expect(install(older).out).toBe(`${header(older)}Replacing Opum Core 1.0.2 with 1.0.3 ...\n`);
    const same = machine();
    core(same, "1.0.3");
    const before = folders(same.fx);
    expect(install(same).out).toBe(`${header(same)}Opum Core 1.0.3 is already installed.\n`);
    expect(calls(same)).toEqual(["core setup --yes | tty=false"]);
    expect(folders(same.fx)).toEqual(before);
  });

  test("OPUM_VERSION is installed as it is, without asking the registry", () => {
    for (const version of ["1.0.3", "1.0.10", "1.2.0", "2.0.0"]) {
      const m = machine({ env: () => ({ OPUM_VERSION: version }) });
      expect(install(m).code).toBe(0);
      expect(installs(m)).toEqual([`npm:/npm-global install -g --ignore-scripts @opum-ai/core@${version} | cwd=/`]);
      expect(m.log().filter((line) => line.includes(" view "))).toEqual([]);
    }
  });

  test("setup's exit code is the script's", () => {
    expect(install(machine({ env: () => ({ STUB_EXIT: "6" }) })).code).toBe(6);
  });

  test("a folder for npm that doesn't exist yet is writable when its parent is", () => {
    const m = machine({ setup: (fx) => rmSync(join(fx, "npm-global"), { recursive: true }) });
    expect(install(m).code).toBe(0);
    expect(installs(m)).toHaveLength(1);
  });

  test("root without sudo, as in a container, is fine", () => {
    for (const env of [{ STUB_UID: "0" }, { STUB_UID: "0", SUDO_USER: "root" }, { SUDO_USER: "sam" }])
      expect(install(machine({ env: () => env })).code).toBe(0);
  });

  test("Bun installs when there is no npm", () => {
    const m = machine({
      without: ["npm"],
      stubs: (fx) => ({
        bun: `echo "bun $* | cwd=$PWD" >> "$STUB_LOG"
case "$1" in
  --version) echo 1.3.14 ;;
  pm) [ -f package.json ] || { echo 'error: No package.json was found' >&2; exit 1; }
    echo 1.0.3 ;;
  add) /bin/mkdir -p "${fx}/home/.bun/install/global/node_modules/@opum-ai/core/bin"
    /bin/cp "${fixtures}/core.js" "${fx}/home/.bun/install/global/node_modules/@opum-ai/core/bin/opum.cjs" ;;
esac`,
      }),
    });
    const run = install(m);
    expect(run.out).toBe(`Using Bun 1.3.14 at ${m.fx}/bin/bun\nIts global folder is ${m.fx}/home/.bun/install/global/node_modules\nInstalling Opum Core 1.0.3 ...\n`);
    expect(calls(m)).toEqual(["bun add -g --ignore-scripts @opum-ai/core@1.0.3 | cwd=/", "core setup --yes | tty=false"]);
    expect(m.log().find((line) => line.startsWith("bun pm "))).toStartWith(`bun pm view @opum-ai/core version | cwd=${m.fx}/opum.`);
  });

  test("--dry-run without Core shows the script's own steps and changes nothing", () => {
    const m = machine();
    const before = folders(m.fx);
    const run = install(m, ["--dry-run"]);
    expect(run.out).toBe(
      "Nothing is changed. The script would run:\n  npm install -g --ignore-scripts @opum-ai/core@1.0.3\n  opum setup\nAfter Core is installed, opum setup --dry-run shows the rest.\n",
    );
    expect(run.code).toBe(0);
    expect(calls(m)).toEqual([]);
    expect(folders(m.fx)).toEqual(before);
  });

  test("--dry-run with this Core starts setup --dry-run", () => {
    const m = machine();
    core(m, "1.0.3");
    expect(install(m, ["--dry-run"]).code).toBe(0);
    expect(calls(m)).toEqual(["core setup --dry-run | tty=false"]);
  });

  test("a Core of pnpm that has setup is used as it is", () => {
    const m = machine(otherCore("home/Library/pnpm", true));
    const run = install(m);
    expect(run.out).toBe("Opum Core 1.0.2 is already installed.\n");
    expect(calls(m)).toEqual(["other setup --yes"]);
  });

  test("without the file in the global folder, opum on PATH is started", () => {
    const m = machine({
      stubs: (fx) => ({
        npm: npmStub(fx, join(fx, "npm-global")).replace('/bin/cp "', 'true "'),
        opum: 'case "$1" in --version) echo 1.0.3 ;; *) echo "other $*" >> "$STUB_LOG" ;; esac',
      }),
    });
    core(m, "1.0.2");
    rmSync(join(m.fx, "npm-global/lib/node_modules/@opum-ai/core/bin/opum.cjs"));
    expect(install(m).code).toBe(0);
    expect(calls(m).at(-1)).toBe("other setup --yes");
  });

  // S23. A shell's startup file puts a second npm first: the script names that one.
  test("a startup file that changes PATH: the named npm is the one that changes", () => {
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
    const run = install(m, ["--yes"], zsh);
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
const UNCHANGED = `${FAILED("npm")}\nNothing was changed.\n`;
const NO_FOLDER = (command: string, name = "npm") => `${name} did not name its global folder.\nRun ${command} to see why, then run the Opum command again.${NOTHING}`;
/** $FX stands for the machine's temporary folder. */
const MISSING = (tool: string, folder: string) =>
  `This file of Opum Core is missing:\n  $FX/${folder}/@opum-ai/core/bin/opum.cjs\nInstall Core again with:\n  ${tool} -g --ignore-scripts @opum-ai/core@1.0.3\nThen run the Opum command again.\n`;
const NPM_MISSING = MISSING("npm install", "npm-global/lib/node_modules");
const BUN_MISSING = MISSING("bun add", "home/.bun/install/global/node_modules");
const bunStub = (fail: string) => ({
  without: ["npm"],
  stubs: () => ({ bun: `case "$1" in --version) echo 1.3.14 ;; pm) ${fail === "pm" ? "exit 1" : "echo 1.0.3"} ;; add) exit ${fail === "add" ? 1 : 0} ;; esac` }),
});
const staleOpum = { stubs: () => ({ opum: 'case "$1" in --version) echo 1.0.2 ;; *) echo "other $*" >> "$STUB_LOG" ;; esac' }) };
const env = (values: Record<string, string>): Machine => ({ env: () => values });

/** Each way npm, Bun or setup can fail: the exit code is that of the failure, and the text says so. */
const FAILURES: [string, Machine, number, string | RegExp][] = [
  ["the version lookup fails", env({ STUB_VIEW_FAIL: "1" }), 1, UNCHANGED],
  ["the version lookup answers nothing", env({ STUB_LATEST: "" }), 1, UNCHANGED],
  ["the version lookup answers a page", env({ STUB_LATEST: "<html>" }), 1, UNCHANGED],
  ["the version lookup answers two lines", env({ STUB_LATEST: "1.0.3\\n1.0.4" }), 1, UNCHANGED],
  ["the global folder can't be asked", env({ STUB_ROOT_FAIL: "1" }), 1, NO_FOLDER("npm root -g")],
  ["the global folder is empty", env({ STUB_ROOT: "" }), 1, NO_FOLDER("npm root -g")],
  ["the global folder is not a full path", env({ STUB_ROOT: "lib/node_modules" }), 1, NO_FOLDER("npm root -g")],
  ["the global folder is two lines", env({ STUB_ROOT: "/a\\n/b" }), 1, NO_FOLDER("npm root -g")],
  ["the prefix can't be asked", env({ STUB_PREFIX_FAIL: "1" }), 1, NO_FOLDER("npm prefix -g")],
  ["the prefix is empty", env({ STUB_PREFIX: "" }), 1, NO_FOLDER("npm prefix -g")],
  ["the install fails", env({ STUB_FAIL: "1" }), 1, `npm error boom\n${FAILED("npm")}`],
  ["the install ends with 0 and there is no program", env({ STUB_NO_ENTRY: "1" }), 1, NPM_MISSING],
  ["the same, with an older opum on PATH", { ...staleOpum, ...env({ STUB_NO_ENTRY: "1" }) }, 1, NPM_MISSING],
  ["the installed program doesn't start", env({ STUB_BROKEN: "1" }), 1, /SyntaxError/],
  ["setup ends with 6", env({ STUB_EXIT: "6" }), 6, ""],
  ["setup ends with 7", env({ STUB_EXIT: "7" }), 7, ""],
  ["setup ends with 130", env({ STUB_EXIT: "130" }), 130, ""],
  ["Bun's version lookup fails", bunStub("pm"), 1, `${FAILED("Bun")}\nNothing was changed.\n`],
  ["Bun's install fails", bunStub("add"), 1, FAILED("Bun")],
  ["Bun's install ends with 0 and there is no program", bunStub("none"), 1, BUN_MISSING],
];

describe.skipIf(!posixHost)("install.sh when npm, Bun or setup fails", () => {
  test.each(FAILURES)("%s", (_name, options, code, error) => {
    const m = machine(options);
    const run = install(m);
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

describe.skipIf(!posixHost)("install.sh and the folder it is started in", () => {
  test.each([
    ["in a repository", at("project/npm-in", "project/sub", "project"), "npm's", "project/npm-in/lib/node_modules"],
    ["in a folder without .git", at("plain/npm-in", "plain"), "npm's", "plain/npm-in/lib/node_modules"],
    [
      "with Bun",
      { ...bunStub("none"), cwd: "plain", env: (fx: string) => ({ BUN_INSTALL: `${fx}/plain/bun` }), setup: (fx: string) => mkdirSync(join(fx, "plain")) },
      "Bun's",
      "plain/bun/install/global/node_modules",
    ],
  ] as [string, Machine, string, string][])("refuses a global folder inside the project: %s", (_name, options, whose, folder) => {
    const m = machine(options);
    const run = install(m);
    expect(run.err).toBe(
      `${whose} global folder lies inside the project folder you are in:\n  ${m.fx}/${folder}\nRun the command again from another folder, for example your home folder.${NOTHING}`,
    );
    expect(run.code).toBe(1);
    expect(installs(m)).toEqual([]);
  });

  test.each([["node", "Node.js"], ["git", "Git"], ["npm", "npm"]])("%s only in a skipped PATH entry is named as such", (file, name) => {
    const m = machine({
      without: [file],
      cwd: "plain",
      setup: (fx) => {
        mkdirSync(join(fx, "plain/tools"), { recursive: true });
        program(join(fx, "plain/tools", file), "exit 9");
      },
      env: (fx) => ({ PATH: `${fx}/bin:${fx}/plain/tools` }),
    });
    const run = install(m);
    expect(run.err).toBe(`${name} is only found inside the folder you are in:\n  ${m.fx}/plain/tools\nRun the command again from another folder, for example your home folder.${NOTHING}`);
    expect(run.code).toBe(1);
  });

  test("a folder Bun can't write to stops before the install", () => {
    const m = machine({ ...bunStub("none"), setup: (fx) => mkdirSync(join(fx, "home/.bun"), { mode: 0o555 }) });
    const run = install(m);
    expect(run.err).toBe(
      `Bun can't write to its global folder:\n  ${m.fx}/home/.bun/install/global/node_modules\nGive Bun a folder of your own:\n  export BUN_INSTALL="$HOME/.bun-global"\n  export PATH="$HOME/.bun-global/bin:$PATH"\nAdd both lines to your shell's profile too, so that they stay.\nThen run the Opum command again.${NOTHING}`,
    );
    expect(installs(m)).toEqual([]);
  });

  test("started in home, a global folder below home is fine", () => {
    for (const options of [at("home/.npm-global", "home"), at("home/.npm-global", "home", "home"), at("npm-global", "elsewhere")]) {
      const m = machine(options);
      expect(install(m).code).toBe(0);
      expect(installs(m)).toHaveLength(1);
    }
  });

  test.each(Object.entries(SHELLS))("in %s, PATH entries of the project and relative ones are not used", (_name, shell) => {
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
    expect(spawn(m, [...shell, "-s", "--", "--yes"], m.text).code).toBe(0);
    expect(m.log().filter((line) => line.startsWith("stray"))).toEqual([]);
    expect(installs(m)).toHaveLength(1);
  });

  test.each(Object.entries(SHELLS))("in %s, a home folder with spaces and other letters works", (_name, shell) => {
    const home = "Jöse Ñ 名";
    const m = machine({ ...at(`${home}/.npm-global`, home), env: (fx) => ({ HOME: `${fx}/${home}` }) });
    const run = install(m, ["--yes"], shell);
    expect(run.out).toContain(`Its global folder is ${m.fx}/${home}/.npm-global/lib/node_modules\n`);
    expect(run.code, run.err).toBe(0);
    expect(calls(m).at(-1)).toBe("core setup --yes | tty=false");
  });

  test.each(Object.entries(SHELLS))("in %s, only the ten digits make an OPUM_VERSION", (_name, shell) => {
    for (const version of ["١.٠.٣", "１.0.3", "1.0.³", "1.0.99999999999999999999"]) {
      const m = machine(env({ OPUM_VERSION: version, LC_ALL: "en_US.UTF-8" }));
      expect(install(m, ["--yes"], shell).err).toContain("OPUM_VERSION must be");
      expect(installs(m)).toEqual([]);
    }
  });

  test("a folder that is only named volta, yarn or pnpm doesn't own opum", () => {
    for (const folder of ["volta/bin", "yarn/global/bin", "home/pnpm"]) {
      const m = machine(otherCore(folder));
      expect(install(m).code, folder).toBe(0);
      expect(installs(m)).toHaveLength(1);
    }
  });

  test("--help and an unknown option are answered before anything is installed", () => {
    const help = machine();
    expect(install(help, ["--yes", "--help"])).toEqual({ code: 0, out: HELP, err: "" });
    for (const option of ["--product", "tasks", "--json"]) {
      const m = machine();
      expect(install(m, ["--yes", option])).toEqual({ code: 2, out: "", err: `opum: unknown option ${option}. Run opum setup --help.\n` });
      expect(m.log()).toEqual([]);
    }
    expect(help.log()).toEqual([]);
    const all = ["--yes", "--products", "none", "--skills", "all", "--agents", "claude", "--no-agents"];
    const m = machine();
    expect(install(m, all).code).toBe(0);
    expect(calls(m).at(-1)).toBe(`core setup ${all.join(" ")} | tty=false`);
  });
});

// S5. The script comes through a pipe; setup reads what a person types on the terminal.
describe.skipIf(!posixHost)("install.sh in a terminal", () => {
  // The outer shell stands for the person's own, which Ctrl-C doesn't end.
  const onTerminal = (m: Fixture, shell: string[], steps: string[]) => {
    preflight(m, shell);
    writeFileSync(join(m.fx, "install.sh"), m.text);
    const python = Bun.which("python3")!;
    return spawn(
      m,
      [python, join(fixtures, "pty-run.py"), ...steps, "--", "/bin/sh", "-c", `trap : INT; /bin/cat "$0" | ${shell.join(" ")}`, join(m.fx, "install.sh")],
      "",
    );
  };

  test.each(Object.entries(SHELLS))("typed answers reach setup in %s", (_name, shell) => {
    const m = machine({ env: () => ({ STUB_ASK: "1" }) });
    const run = onTerminal(m, shell, ["first? =yes\\r", "second? =no\\r"]);
    expect(run.code, run.out).toBe(0);
    expect(calls(m).slice(-2)).toEqual(["core setup | tty=true", "answers yes,no"]);
  });

  test.each(Object.entries(SHELLS))("Ctrl-C while setup works: %s waits too and returns 130", (_name, shell) => {
    const m = machine({ env: () => ({ STUB_WORK: "1" }) });
    const run = onTerminal(m, shell, ["working=\\x03"]);
    expect(run.out).toContain("Stopped.");
    expect(run.code, run.out).toBe(130);
  });

  test.each(Object.entries(SHELLS))("Ctrl-C at a question: %s waits for setup's last words and returns 130", (_name, shell) => {
    const m = machine({ env: () => ({ STUB_ASK: "1" }) });
    const run = onTerminal(m, shell, ["first? =\\x03"]);
    expect(run.out).toContain("Stopped.");
    expect(run.code).toBe(130);
  });
});

describe("the text of install.sh", () => {
  const lines = script.split("\n").slice(0, -1);
  const start = lines.findIndex((line) => line.includes("--- texts ---"));
  const end = lines.findIndex((line) => line.includes("--- end of texts ---"));
  const code = [...lines.slice(0, start), ...lines.slice(end)].filter((line) => !line.trim().startsWith("#"));

  test("is ASCII, and the call is inside the group that ends the file", () => {
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(script)).toBe(true);
    expect(lines.slice(-2)).toEqual(['opum_install "$@"', "}"]);
  });

  // zsh holds `modules`, `path`, `status` and others: every variable has the script's prefix.
  test("sets only variables that start with opum_", () => {
    // Quoted text, also a program over several lines, is not the shell's own.
    const shellCode = code.join("\n").replaceAll("$opum_name's", "$opum_name").replace(/'[^']*'/g, "''");
    const set = [...shellCode.matchAll(/(?:^[ \t]*|[;&|()][ \t]*|\bfor )([A-Za-z_]\w*)(?:=(?![=\s])| in "\$)/gm)].map((match) => match[1]!);
    expect(set.length).toBeGreaterThan(20);
    // PATH is the one the script cleans; CDPATH is emptied for one cd.
    expect(set.filter((name) => !name.startsWith("opum_") && name !== "PATH" && name !== "CDPATH")).toEqual([]);
  });

  // S16. Only a text may name such a command.
  test("outside the texts, runs no sudo, removes nothing, edits no profile and fetches nothing", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const forbidden = /(^|[\s;&|("'])(sudo|su|doas|rm|rmdir|unlink|curl|wget)([\s;&|)"']|$)|\.(bashrc|zshrc|zshenv|profile|bash_profile)\b|>>/;
    // The system's own package command for Git and Node.js is a string for a text, not a command.
    const commands = code.map((line) => line.replace(/opum_command='sudo (apt|dnf|pacman|zypper) [A-Za-z -]+'/, ""));
    expect(commands.filter((line) => forbidden.test(line))).toEqual([]);
  });
});

test("CI runs the script's checks in jobs that are already required", () => {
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
