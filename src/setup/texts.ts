/**
 * The texts of `opum setup` (plan section 2), kept in one place so that words
 * can change without touching logic. Nothing here reads or starts anything.
 * The texts of install.sh and install.ps1 (2.1, 2.2, and the script's own
 * `--dry-run`) are in those scripts.
 */
import { globalFolderInProject, RUN_ELSEWHERE } from "../launcher/presence.js";
import type { AgentId, EarlierCommand, OtherTool, ProductId } from "./types.js";

export const DOWNLOAD_NODE = "https://nodejs.org/en/download";
export const DOWNLOAD_GIT = "https://git-scm.com/downloads";
export const BUN_MINIMUM = "1.3.14";
export const BUN_INSTALL_ARGS: readonly string[] = Object.freeze(["install", "-g", "--no-force", "--allow-scripts=bun", "bun"]);
export { RUN_ELSEWHERE };

export const AGENT_NAMES: Readonly<Record<AgentId, string>> = Object.freeze({ claude: "Claude Code", codex: "Codex" });
export const PRODUCT_NAMES: Readonly<Record<ProductId, string>> = Object.freeze({
  tasks: "Tasks",
  context: "Context",
  tracker: "Tracker",
});

/** `npm.cmd` on Windows, which PowerShell starts where it refuses `npm.ps1`. */
export function npmCommand(platform: NodeJS.Platform): string {
  return platform === "win32" ? "npm.cmd" : "npm";
}

function lines(...text: readonly string[]): string {
  return text.map((line) => `${line}\n`).join("");
}

/** "a", "a and b", "a, b, and c". */
function series(items: readonly string[]): string {
  if (items.length < 3) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

// ---- the width of everything setup says --------------------------------------

const WIDTH = 80;
/** A path inside a sentence: from here to the end of its line nothing is broken. */
const PATH_START = /^(\/|~\/|[A-Za-z]:\\)/;

/** One line broken at blanks, never inside a word; a longer word keeps a line of its own. */
function fold(line: string, width: number): readonly string[] {
  const end = line.length - line.trimEnd().length;
  const words = line.trimEnd().split(" ");
  const path = words.findIndex((word) => PATH_START.test(word));
  if (path >= 0) words.splice(path, words.length - path, words.slice(path).join(" "));
  // A command stays on one line so that it can be copied: all after "run:", or opum with the word behind it and its -- options.
  const run = words.indexOf("run:");
  if (run >= 0 && run + 1 < words.length) words.splice(run + 1, words.length - run - 1, words.slice(run + 1).join(" "));
  else
    for (let at = 0; at < words.length - 1; at++) {
      if (words[at] !== "opum") continue;
      let last = at + 1;
      while (words[last + 1]?.startsWith("--") === true) last++;
      words.splice(at, last - at + 1, words.slice(at, last + 1).join(" "));
    }
  const out: string[] = [];
  let at = words[0] as string;
  for (const word of words.slice(1)) {
    if (at.length + 1 + word.length <= width) at += ` ${word}`;
    else {
      out.push(at);
      at = word;
    }
  }
  return [...out, at + " ".repeat(end)];
}

/** Every text setup prints goes through this. An indented line is one to copy, and stays whole. */
export const wrap = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line.startsWith(" ") || line.trimEnd().length <= WIDTH ? line : fold(line, WIDTH).join("\n")))
    .join("\n");

// ---- 2.2, the stops setup makes itself --------------------------------------

function stop(...text: readonly string[]): string {
  return lines(...text, "", "Nothing was changed.");
}

/** What to show for installing Node.js or Git: a command, or a page. */
export type Help = { readonly command: string } | { readonly page: string };

const help = (how: Help): readonly string[] =>
  "command" in how ? ["Install it with:", `  ${how.command}`] : [`Get it from ${how.page}`];

const AGAIN = "Then open a new terminal and run the Opum command again.";

export const nodeTooOld = (version: string, how: Help): string =>
  stop(`Opum needs Node.js 22 or newer. This computer has ${version}.`, ...help(how), AGAIN);

export const gitMissing = (how: Help): string =>
  stop("Opum needs Git, and this computer has no Git.", ...help(how), AGAIN);

function ownFolder(platform: NodeJS.Platform): readonly string[] {
  if (platform === "win32")
    return [
      '  mkdir "$HOME\\npm-global"',
      '  npm.cmd config set prefix "$HOME\\npm-global"',
      '  $env:Path = "$HOME\\npm-global;$env:Path"',
      "Add that folder to Path in the Windows settings too, so that it stays.",
    ];
  return [
    "  mkdir -p ~/.npm-global",
    "  npm config set prefix ~/.npm-global",
    '  export PATH="$HOME/.npm-global/bin:$PATH"',
    "Add the last line to your shell's profile too, so that it stays.",
  ];
}

export const npmNotWritable = (folder: string, platform: NodeJS.Platform): string =>
  stop(
    "npm can't write to its global folder:",
    `  ${folder}`,
    "Give npm a folder of your own:",
    ...ownFolder(platform),
    "This moves the folder for all of npm's global packages.",
    "Or install Node.js with a version manager such as nvm or fnm.",
    "Then install Opum Core there, and run the Opum command again:",
    `  ${npmCommand(platform)} install -g --no-force @opum-ai/core`,
  );

export const SUDO = stop(
  "Please run this command again without sudo.",
  "Opum installs into your own folders and needs no administrator rights.",
);
export const unsupportedSystem = (name: string): string =>
  stop(`Opum runs on macOS, Linux and Windows. This system is ${name}.`);
export const unsupportedArch = (arch: string): string =>
  stop(`Opum runs on x64 and arm64 processors. This Node.js is built for ${arch}.`);
export const ALPINE = stop(
  "Opum doesn't run on Alpine Linux yet. It needs a Linux with glibc, such as Debian, Ubuntu or Fedora.",
);
export const projectFolder = (folder: string): string => stop(globalFolderInProject(folder));

// ---- 2.3 and 2.7, the normal run --------------------------------------------

export const TITLE = "Opum setup\n\n";
/** Before the first thing that can take a while. */
export const CHECKING = "Checking this computer ...\n";

const fact = (label: string, value: string): string => `${label.padEnd(10)}${value}\n`;

export const checked = (os: string, arch: string, node: string, manager: string, managerVersion: string, git: string): string =>
  fact("Checked", `${os} ${arch}, Node ${node}, ${manager}${managerVersion === "" ? "" : ` ${managerVersion}`}, Git ${git}`);

/**
 * Rule 1 (OCORE-95): said right after the header, when setup will change
 * something in an agent that was neither chosen nor left out. `changes` are the
 * agents something can change in; `found` are all the agents that were found,
 * for the `--agents <other>` of the one-of-two form.
 */
export function agentsLine(changes: readonly AgentId[], found: readonly AgentId[]): string {
  const [first, second] = changes;
  if (second !== undefined)
    return `Setup also adds the plugins to ${AGENT_NAMES[first as AgentId]} and ${AGENT_NAMES[second]}. To choose, stop here and run opum setup --agents ${first} (or ${second}), or opum setup --no-agents.\n`;
  const one = first as AgentId;
  const other = found.find((id) => id !== one);
  const leave = other === undefined ? "opum setup --no-agents" : `opum setup --agents ${other}`;
  return `Setup also adds the plugins to ${AGENT_NAMES[one]}. To leave it out, stop here and run ${leave}.\n`;
}

export function found(agents: readonly { readonly id: AgentId; readonly version: string | null }[]): string {
  if (agents.length === 0) return fact("Found", "no coding agent (looked for the commands claude and codex)");
  const named = agents.map(({ id, version }) => (version === null ? AGENT_NAMES[id] : `${AGENT_NAMES[id]} ${version}`));
  return fact("Found", named.join(", "));
}

export const core = (version: string): string => `${fact("Core", version)}\n`;

export const PRODUCT_QUESTIONS: Readonly<Record<ProductId, string>> = Object.freeze({
  tasks: "Install Opum Tasks, a task tracker in your repository? [Y/n] ",
  context: "Install Opum Context, your documents for people and agents? [Y/n] ",
  tracker: "Install Opum Tracker, a local page that shows your tasks? [Y/n] ",
});

export const bunQuestion = (have: string | null): string =>
  have === null
    ? `Tracker needs Bun ${BUN_MINIMUM} or newer. Install Bun from npm now? [Y/n] `
    : `Tracker needs Bun ${BUN_MINIMUM} or newer. You have ${have}. Install a newer Bun from npm now? [Y/n] `;

export const ANSWER_Y_OR_N = "Please answer y or n.\n";

/** Rule 2 (OCORE-95): asked once, right before the first change no one asked for. */
export const CONTINUE = "Continue? [Y/n] ";
/** The answer "No" there: nothing at all was changed. */
export const NOTHING_CHANGED = "\nNothing was changed.\n";

export const alreadyInstalled = (id: ProductId, version: string): string =>
  `Opum ${PRODUCT_NAMES[id]} ${version} is already installed.\n`;
export const newerProduct = (id: ProductId, version: string, latest: string): string =>
  `Opum ${PRODUCT_NAMES[id]} ${version} is installed, and ${latest} is out. To update, run: opum update\n`;
export const fromElsewhere = (id: ProductId, path: string): string =>
  `Opum ${PRODUCT_NAMES[id]} is already installed at ${path}. Setup leaves it as it is.\n`;

export interface SkillLine {
  readonly name: string;
  readonly text: string;
  readonly installed: boolean;
  /** Set when setup uses both agents and the skill is for one of them. */
  readonly only: AgentId | null;
  readonly needs: string | null;
  /** The remarks for the agents that were found. */
  readonly notes: readonly string[];
}

/** The numbered list and the line that asks; the answer is typed after it. */
export function skillList(skills: readonly SkillLine[]): string {
  const rows = skills.flatMap((skill, index) => {
    // The names stand in a column of 22, with at least one space after a longer one.
    const name = skill.name.length < 22 ? skill.name.padEnd(22) : `${skill.name} `;
    // What doesn't fit goes on below, in the column where it began.
    const column = 27;
    const hanging = (head: string, words: string): string[] =>
      fold(words, WIDTH - column).map((part, at) => `${at === 0 ? head : " ".repeat(column)}${part}`);
    const first = hanging(`  ${index + 1}  ${name}`, `${skill.text}${skill.installed ? "  installed" : ""}`);
    const remarks = [
      ...(skill.only === null ? [] : [`${AGENT_NAMES[skill.only]} only`]),
      ...(skill.needs === null ? [] : [`Needs ${skill.needs}`]),
      ...skill.notes,
    ];
    return remarks.length === 0 ? first : [...first, ...hanging(" ".repeat(column), remarks.join(". "))];
  });
  return `\n${lines("Which skills do you want for your agents?", ...rows)}Numbers with commas, "all", or Enter for none: `;
}

export const noSuchNumber = (entry: string): string => `There is no number ${entry}. Please try again.\n`;
/** What was typed, fit to be printed back: without control characters, and not long. */
export const cleaned = (entry: string): string => [...entry.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")].slice(0, 40).join("");
const typed = (entry: string): string => `"${cleaned(entry)}"`;
export const noSuchName = (entry: string): string => `There is no skill ${typed(entry)}. Please try again.\n`;
export const NO_SKILLS_YET = "There are no extra skills to choose from yet.\n";
export const NO_SKILLS_FOR_CODEX = "There are no extra skills for Codex yet.\n";

/** An installer's line: the label in a column of 37, its result after it. */
const progress = (label: string): string => `${label} ...`.padEnd(37);
export const installing = (name: string): string => progress(`Installing ${name}`);
export const agentStep = (agent: AgentId, plugin: string): string => progress(`${AGENT_NAMES[agent]}: ${plugin}`);
export const STILL_DOWNLOADING = "(still downloading) ";
export const DONE_STEP = "done\n";

/** A marketplace that is there is brought up to date before plugins are installed from it. */
export const refreshing = (agent: AgentId): string => `Updating the Opum marketplace in ${AGENT_NAMES[agent]} ...\n`;
export const alsoUpdated = (agent: AgentId): string => `${AGENT_NAMES[agent]} also updated your installed Opum plugins.\n`;
/** `installed`: the plugins this run installed, which Claude Code updates one by one. */
export function refreshFailed(agent: AgentId, installed: readonly string[]): string {
  const commands =
    agent === "codex"
      ? ["codex plugin marketplace upgrade opum"]
      : ["claude plugin marketplace update opum", ...installed.map((name) => `claude plugin update ${name}@opum`)];
  return lines(
    `${AGENT_NAMES[agent]} couldn't update the Opum marketplace, so older versions may have been installed. To update later, run:`,
    ...commands.map((command) => `  ${command}`),
  );
}
/** `wanted`: something chosen for this agent would have come from it. */
export const pointsElsewhere = (agent: AgentId, wanted: boolean): string =>
  `The marketplace named opum in ${AGENT_NAMES[agent]} points to another source, so setup left it alone${
    wanted ? " and installed no Opum plugins there" : ""
  }.\n`;
export const marketplacesUnread = (agent: AgentId): string =>
  `Setup couldn't read the list of marketplaces in ${AGENT_NAMES[agent]}, so it changed nothing there. An old version can be the reason: update ${AGENT_NAMES[agent]}, then run opum setup again.\n`;

// ---- the last screen --------------------------------------------------------

export const DONE = "\nDone.\n";
/** An older Bun comes first on PATH: nothing failed, and yet Tracker doesn't start. */
export const DONE_WITHOUT_TRACKER = "\nDone, but Opum Tracker can't start yet.\n";
export const NOTHING_TO_CHANGE = "\nDone. Nothing had to be changed.\n";
export const INCOMPLETE = "\nDone, but not everything was installed.\n";

/** The skills of one agent, as the last screen names them after a failure. */
export const skillCount = (count: number, agent: AgentId): string =>
  `${count} ${count === 1 ? "skill" : "skills"} in ${AGENT_NAMES[agent]}`;
export const skillsIn = (names: readonly string[], agent: AgentId): string =>
  `${series(names)} in ${AGENT_NAMES[agent]}`;

/** After a run where all went well. */
export const installed = (items: readonly string[]): string => `Installed: ${series(items)}.\n`;
/** After a failure or a stop. */
export const installedSoFar = (items: readonly string[]): string => `Installed: ${items.join(", ")}.\n`;

export function codexPanes(products: readonly ProductId[]): string {
  const names = series(products.map((id) => PRODUCT_NAMES[id]));
  const panes = products.length === 1 ? "Its pane is" : "Their panes are";
  return `Codex gets the skills of ${names}. ${panes} in Claude Code only.\n`;
}

export const restart = (agents: readonly AgentId[]): string =>
  `Restart ${series(agents.map((id) => AGENT_NAMES[id]))} to use the new plugins.\n`;
export const OTHER_AGENTS = "For Gemini CLI and other agents, see https://opum.ai/docs/agents\n";

/**
 * OCORE-93: the one line that ends setup and update on Windows when a printed
 * command begins with `opum` and the installed command is a .cmd file.
 * PowerShell's default settings refuse the `opum.ps1` that npm installs;
 * `opum.cmd` starts. The words are fixed.
 */
export const POWERSHELL = "If PowerShell refuses opum, type opum.cmd instead.";

export function next(products: readonly ProductId[]): string {
  const commands = products.filter((id) => id !== "tracker").map((id) => `  opum ${id} init`);
  return commands.length === 0 ? "" : `\n${lines("Next, in your repository:", ...commands)}`;
}

export const NO_AGENT = lines(
  "Setup found no coding agent. After you install Claude Code or Codex, run: opum setup",
  "A desktop app alone isn't enough. Setup needs the command claude or codex.",
);

// ---- 2.4, checks and warnings -----------------------------------------------

const bunCommands = (platform: NodeJS.Platform, add: string): readonly string[] => [
  `  ${npmCommand(platform)} ${BUN_INSTALL_ARGS.join(" ")}`,
  `  ${add}`,
];
/** Bun is too old or missing, and there is no npm to install it with. */
export const BUN_WITHOUT_NPM = lines(
  `Opum Tracker was left out, because it needs Bun ${BUN_MINIMUM} or newer. Update Bun, then run:`,
  "  opum add tracker",
);
export const marketplaceElsewhere = "a marketplace named opum that points somewhere else is there, and setup leaves it alone";
/** The Bun just installed comes after an older one on PATH, which Tracker would get. */
export const olderBunFirst = (installed: string, found: string, path: string): string =>
  lines(
    `Bun ${installed} was installed, but this computer still finds Bun ${found} first: ${path}`,
    "Tracker needs the newer one. Remove the old one or move it behind the new one in PATH.",
    "Then open a new terminal and run: opum tracker",
  );
/** A person said no to Bun. */
export const bunRefused = (platform: NodeJS.Platform): string =>
  lines("Tracker was left out, because it needs Bun. To add it later:", ...bunCommands(platform, "opum add tracker"));

/**
 * Rule 3 (OCORE-95): said before a repair that runs Bun with `--force`, which
 * installs every global Bun package of the person anew.
 */
export const BUN_FORCE =
  "Repairing with Bun also installs your other global Bun packages again. Changes you made inside them are lost.\n";
/** Why a product the person left the Bun repair out for is named at the end. */
export const bunRepairLeftOut = "you said no to the repair with Bun";
/** Why a product the person left a repair with npm out for is named at the end. */
export const repairLeftOut = "you said no to the repair";
/** Before the Continue question for a repair: which product is repaired. */
export const repair = (name: string): string => `Repair: ${name}\n`;
/** `--yes` adds no other runtime. */
export const bunLeftOut = (platform: NodeJS.Platform, add = "opum add tracker"): string =>
  lines("Tracker was left out, because it needs Bun.", ...bunCommands(platform, add));

/** `command` is the tool's global install, `packages` are exact specs. */
export const otherTool = (tool: OtherTool, command: string, packages: readonly string[]): string =>
  lines(`This Opum Core was installed with ${tool}, so setup can't install the products itself. Run:`, `  ${command} ${packages.join(" ")}`);

export function earlierCommands(found: readonly EarlierCommand[], platform: NodeJS.Platform): string {
  const named = found.map(({ command, version }) => `${command} ${version}`).join(" and ");
  const packages = found.map(({ command }) => `@opum-ai/${command}@latest`).join(" ");
  const one = found.length === 1;
  return lines(
    one ? `The earlier command ${named} is installed. It can stay.` : `The earlier commands ${named} are installed. They can stay.`,
    one ? "If you update it:" : "If you update them, update both together:",
    `  ${npmCommand(platform)} install -g --no-force ${packages}`,
    "To move a project to Opum Tasks and Opum Context, run in it:",
    "  opum tasks migrate",
    "  opum context migrate",
    "Then commit the result.",
  );
}

/** Said at the end when PATH finds another opum before this one. */
export const otherOpumFirst = (core: string, path: string, folder: string): string =>
  lines(
    `Opum Core ${core} is installed, but this computer still finds another opum first:`,
    `  ${path}`,
    "If that is an old Opum, remove it. If it is another program, put this folder before its folder in PATH:",
    `  ${folder}`,
  );

/**
 * `export PATH="<folder>:$PATH"`, or the single-quoted form when the folder's
 * name contains one of `$`, a backtick, `"` or `\`; each `'` in the folder is
 * then written as `'\''`.
 */
function pathExport(folder: string): string {
  return /[$`"\\]/.test(folder)
    ? `'${folder.replace(/'/g, "'\\''")}':"$PATH"`
    : `"${folder}:$PATH"`;
}

export const notOnPath = (folder: string, platform: NodeJS.Platform): string =>
  platform === "win32"
    ? `Add this folder to Path in the Windows settings: ${folder}\n`
    : lines("The command opum isn't on your PATH yet. Add this line to your shell's profile:", `  export PATH=${pathExport(folder)}`);

export const SKILLS_UNREADABLE = lines(
  "Setup can't read the list of skills from github.com right now, so it doesn't ask about skills.",
  "To add some later, run: opum setup",
);

const updateCore = (manager: "npm" | "bun", platform: NodeJS.Platform): string =>
  `${manager === "bun" ? "bun add -g" : `${npmCommand(platform)} install -g --no-force`} @opum-ai/core@latest`;

export const coreTooOldForSkills = (manager: "npm" | "bun", platform: NodeJS.Platform): string =>
  lines(
    "This Opum Core is too old to read the list of skills, so setup doesn't ask about skills.",
    `To update it, run: ${updateCore(manager, platform)}`,
  );

export function withoutDetails(names: readonly string[]): string {
  const [them, were] = names.length === 1 ? ["it", "it wasn't"] : ["them", "they weren't"];
  return `The marketplace also has ${series(names)}. Setup has no details about ${them} yet, so ${were} offered.\n`;
}

export const newerCore = (latest: string, current: string, manager: "npm" | "bun", platform: NodeJS.Platform): string =>
  lines(`Opum Core ${latest} is out, and you have ${current}. To update it, run:`, `  ${updateCore(manager, platform)}`);

// ---- 2.5, failures ----------------------------------------------------------

export const NOT_INSTALLED = "Not installed:\n";

/** One thing that is missing, why, and the command that tries again, where one helps.
 * A reason that ends with a command of its own (it has a line break) keeps it. */
export const notInstalled = (what: string, why: string, command?: string): string =>
  command === undefined
    ? lines(`  ${what}: ${why}.`)
    : why.includes("\n")
      ? lines(`  ${what}: ${why}`, "  Then try again:", `    ${command}`)
      : lines(`  ${what}: ${why}. To try again:`, `    ${command}`);

export const mayNotStart = (name: string, repair: string): string =>
  lines(`  ${name}: may not start now. To repair it, run:`, `    ${repair}`);

/** The install said it worked and left another version: never "Installed". */
export const stillAt = (name: string, found: string, wanted: string, repair: string): string =>
  lines(`  ${name}: is still ${found}, not ${wanted}. To repair it, run:`, `    ${repair}`);

export const pluginIn = (plugin: string, agent: AgentId): string => `${plugin} in ${AGENT_NAMES[agent]}`;

const times = (tries: number): string => (tries === 2 ? "tried twice" : `tried ${tries} times`);
export const noAnswer = (minutes: number, tries: number): string => `no answer after ${minutes} minutes, ${times(tries)}`;
export const agentFailed = (agent: AgentId, tries: number): string => `${AGENT_NAMES[agent]} ended with an error, ${times(tries)}`;
export const managerFailed = (manager: "npm" | "bun"): string => `${manager} ended with an error (its message is above)`;
/** The reason ends with the command to update, which `notInstalled` keeps on its own line. */
export const agentTooOld = (agent: AgentId, needs: string, have: string): string =>
  agent === "claude"
    ? `it needs ${AGENT_NAMES.claude} ${needs} or newer; you have ${have}. To update:\n    claude update`
    : `it needs ${AGENT_NAMES.codex} ${needs} or newer; you have ${have}. To update, if you installed Codex with npm:\n    npm install -g --no-force @openai/codex@latest`;
export const versionRefused = "no version could be installed (the message is above)";
export const skillsUnread = "setup couldn't read the list of skills";
export const needsBun = "it needs Bun";
export const noAgentForIt = "no coding agent was found or chosen for it";
const TOOL_NAMES: Readonly<Record<OtherTool, string>> = { pnpm: "pnpm", yarn: "Yarn", volta: "Volta" };
export const cantInstallWith = (tool: OtherTool): string => `setup can't install with ${TOOL_NAMES[tool]}`;

// ---- 2.6, Ctrl-C ------------------------------------------------------------

export const stoppedAtQuestion = (coreVersion: string): string =>
  lines(`Stopped. Opum Core ${coreVersion} is installed. Nothing else was changed.`, "To go on later, run: opum setup");

export const stoppedWhileInstalling = (done: readonly string[], underWay: string | null): string =>
  `Stopped.\n${installedSoFar(done)}${underWay === null ? "" : `Stopped in the middle of: ${underWay}.\n`}To go on, run: opum setup\n`;

/** At the first Ctrl-C during an install, which is not ended by force. */
export const waitingFor = (manager: "npm" | "bun", platform: NodeJS.Platform): string =>
  `Waiting for ${manager === "bun" ? "Bun" : manager} to finish cleanly. This can take a few minutes. ${
    // Closing the window ends npm with it there, and can leave the product broken.
    platform === "win32" ? "Keep this window open. " : ""
  }Press Ctrl-C again to stop at once.\n`;

/** After a stop that left an install incomplete. */
export const stoppedBroken = (done: readonly string[], name: string, repair: string): string =>
  `Stopped.\n${installedSoFar(done)}${lines(`${name} may not start now. To repair it, run:`, `  ${repair}`)}To go on, run: opum setup\n`;

// ---- 2.9, --dry-run ----------------------------------------------------------

export const DRY_RUN_TITLE = "Opum setup --dry-run: nothing is changed.\n\n";

export function dryRun(commands: readonly string[], right: readonly string[]): string {
  const run = commands.length === 0 ? [] : ["Setup would run:", ...commands.map((command) => `  ${command}`)];
  const kept = right.length === 0 ? [] : ["Already right:", ...right.map((item) => `  ${item}`)];
  return lines(...run, ...kept);
}

/** Rule 3 (OCORE-95): under the Bun `--force` step of `--dry-run`, the sentence stands there. */
export const bunForceUnderStep = (): string =>
  `  ${fold(BUN_FORCE.trimEnd(), WIDTH - 2).join("\n  ")}`;

// ---- 2.10 and 2.11, options -------------------------------------------------

export const HELP = lines(
  "Usage: opum setup [options]",
  "",
  "Installs Opum's products, and its plugins for Claude Code and Codex.",
  "It asks before it installs. You can run it again at any time.",
  "",
  "Options:",
  "  --yes               Don't ask. Installs Tasks, Context, and Tracker if Bun is there",
  "  --products <list>   tasks, context, tracker, or none",
  "  --skills <list>     Names of skills, all, or none",
  "  --agents <list>     claude, codex",
  "  --no-agents         Leave the coding agents alone",
  "  --dry-run           Show the steps, change nothing",
  "  --help              Print this help",
  "",
  "Lists are separated by commas: --products tasks,context",
);

const wrong = (text: string): string => `opum: ${text}\n`;
export const unknownOption = (option: string): string => wrong(`unknown option ${typed(option)}. Run opum setup --help.`);
export const missingList = (option: string): string => wrong(`${option} needs a list. Run opum setup --help.`);
export const unknownProduct = (name: string): string =>
  wrong(`--products knows tasks, context, tracker and none, not ${typed(name)}.`);
export const unknownAgent = (name: string): string => wrong(`--agents knows claude and codex, not ${typed(name)}.`);
export const unknownSkill = (name: string, known: readonly string[]): string =>
  wrong(`--skills doesn't know ${typed(name)}. Known: ${known.join(", ")}.`);
export const skillHeld = (name: string): string =>
  wrong(`${name} isn't offered yet. It is waiting for a version with the new command names.`);
export const skillForOneAgent = (name: string, only: AgentId, used: AgentId): string =>
  wrong(`${name} works only in ${AGENT_NAMES[only]}, and setup uses only ${AGENT_NAMES[used]} here.`);
export const agentNotFound = (agent: AgentId): string => wrong(`--agents ${agent}: the command ${agent} wasn't found.`);
export const NO_TERMINAL = wrong("setup has no terminal to ask questions. Run: opum setup --yes");
/** 3.2: `main(["setup"])`, called by another program. */
export const NOT_FROM_MAIN = wrong("start setup with the opum command");
