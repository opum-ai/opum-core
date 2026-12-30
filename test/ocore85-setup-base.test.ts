import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as t from "../src/setup/texts.js";

// OCORE-85: the screens of plan section 2, copied here as they stand there, built from texts.ts.

const screen = (...lines: string[]) => lines.join("\n");

test("2.3, the normal run", () => {
  const skills = [
    { name: "opum-output-styles", text: "A style that marks what was checked", needs: null },
    { name: "proof-skills", text: "Find bugs with TLA+ and Lean", needs: "Java 11 and Python 3" },
  ].map((skill) => ({ ...skill, installed: false, only: "claude" as const, notes: [] }));
  expect(
    t.TITLE +
      t.checked("macOS", "arm64", "24.4.0", "npm", "11.21.3", "2.51.0") +
      t.found([{ id: "claude", version: "2.1.358" }, { id: "codex", version: "0.180.0" }]) +
      t.core("1.0.3") +
      t.wrap(t.agentsLine(["claude", "codex"], ["claude", "codex"])) +
      "\n" +
      t.PRODUCT_QUESTIONS.tasks + "\n" +
      t.bunQuestion(null) + t.skillList(skills) + "\n\n" +
      t.installing("Opum Tasks") + "1.0.2\n" +
      t.installing("Bun") + "1.5.0\n" +
      t.agentStep("claude", "opum-tasks") + t.DONE_STEP +
      t.agentStep("codex", "opum-context") + t.DONE_STEP +
      t.DONE +
      t.installed(["Tasks", "Context", "Tracker", "Bun", t.skillsIn(["test-skills"], "claude")]) +
      t.codexPanes(["tasks", "context"]) +
      t.restart(["claude", "codex"]) +
      t.OTHER_AGENTS +
      t.next(["tasks", "context", "tracker"]),
  ).toBe(screen(
    "Opum setup",
    "",
    "Checked   macOS arm64, Node 24.4.0, npm 11.21.3, Git 2.51.0",
    "Found     Claude Code 2.1.358, Codex 0.180.0",
    "Core      1.0.3",
    "",
    "Setup also adds the plugins to Claude Code and Codex. To choose, stop here and",
    "run opum setup --agents claude (or codex), or opum setup --no-agents.",
    "",
    "Install Opum Tasks, a task tracker in your repository? [Y/n] ",
    "Tracker needs Bun 1.3.14 or newer. Install Bun from npm now? [Y/n] ",
    "Which skills do you want for your agents?",
    "  1  opum-output-styles    A style that marks what was checked",
    "                           Claude Code only",
    "  2  proof-skills          Find bugs with TLA+ and Lean",
    "                           Claude Code only. Needs Java 11 and Python 3",
    'Numbers with commas, "all", or Enter for none: ',
    "",
    "Installing Opum Tasks ...            1.0.2",
    "Installing Bun ...                   1.5.0",
    "Claude Code: opum-tasks ...          done",
    "Codex: opum-context ...              done",
    "",
    "Done.",
    "Installed: Tasks, Context, Tracker, Bun, and test-skills in Claude Code.",
    "Codex gets the skills of Tasks and Context. Their panes are in Claude Code only.",
    "Restart Claude Code and Codex to use the new plugins.",
    "For Gemini CLI and other agents, see https://opum.ai/docs/agents",
    "",
    "Next, in your repository:",
    "  opum tasks init",
    "  opum context init",
    "",
  ));
});

test("2.5 and 2.6, a failure and a stop", () => {
  expect(
    t.INCOMPLETE +
      t.installedSoFar(["Tasks", "Context", t.skillCount(1, "claude")]) +
      t.NOT_INSTALLED +
      t.notInstalled(t.pluginIn("opum-tasks", "codex"), t.noAnswer(3, 2), "codex plugin add opum-tasks@opum") +
      t.notInstalled("Opum Tracker", t.managerFailed("npm"), "opum add tracker") +
      t.stoppedAtQuestion("1.0.3") +
      t.stoppedWhileInstalling(["Opum Core 1.0.3", "Tasks"], "Opum Context"),
  ).toBe(screen(
    "",
    "Done, but not everything was installed.",
    "Installed: Tasks, Context, 1 skill in Claude Code.",
    "Not installed:",
    "  opum-tasks in Codex: no answer after 3 minutes, tried twice. To try again:",
    "    codex plugin add opum-tasks@opum",
    "  Opum Tracker: npm ended with an error (its message is above). To try again:",
    "    opum add tracker",
    "Stopped. Opum Core 1.0.3 is installed. Nothing else was changed.",
    "To go on later, run: opum setup",
    "Stopped.",
    "Installed: Opum Core 1.0.3, Tasks.",
    "Stopped in the middle of: Opum Context.",
    "To go on, run: opum setup",
    "",
  ));
});

test("2.4, checks and warnings, with npm.cmd on Windows", () => {
  expect(
    t.bunRefused("linux") +
      t.otherTool("pnpm", "pnpm add -g", ["@opum-ai/tasks@1.0.2", "@opum-ai/context@1.0.2"]) +
      t.earlierCommands([{ command: "lore", version: "0.15.1" }, { command: "quest", version: "0.15.1" }], "darwin") +
      t.notOnPath("/Users/sam/.npm-global/bin", "darwin") +
      t.withoutDetails(["rust-skills"]) +
      t.newerCore("1.0.4", "1.0.3", "npm", "linux"),
  ).toBe(screen(
    "Tracker was left out, because it needs Bun. To add it later:",
    "  npm install -g --no-force --allow-scripts=bun bun",
    "  opum add tracker",
    "This Opum Core was installed with pnpm, so setup can't install the products itself. Run:",
    "  pnpm add -g @opum-ai/tasks@1.0.2 @opum-ai/context@1.0.2",
    "The earlier commands lore 0.15.1 and quest 0.15.1 are installed. They can stay.",
    "If you update them, update both together:",
    "  npm install -g --no-force @opum-ai/lore@latest @opum-ai/quest@latest",
    "To move a project to Opum Tasks and Opum Context, run in it:",
    "  opum tasks migrate",
    "  opum context migrate",
    "Then commit the result.",
    "The command opum isn't on your PATH yet. Add this line to your shell's profile:",
    '  export PATH="/Users/sam/.npm-global/bin:$PATH"',
    "The marketplace also has rust-skills. Setup has no details about it yet, so it wasn't offered.",
    "Opum Core 1.0.4 is out, and you have 1.0.3. To update it, run:",
    "  npm install -g --no-force @opum-ai/core@latest",
    "",
  ));
  for (const text of [t.bunLeftOut("win32"), t.newerCore("1.0.4", "1.0.3", "npm", "win32"), t.npmNotWritable("C:\\n", "win32")])
    expect(text).toContain("npm.cmd ");
  expect(t.notOnPath("C:\\Users\\sam\\npm-global", "win32")).toBe(
    "Add this folder to Path in the Windows settings: C:\\Users\\sam\\npm-global\n",
  );
});

test("the stops end with 'Nothing was changed.', and a long skill name keeps one space", () => {
  expect(t.gitMissing({ command: "xcode-select --install" })).toBe(screen(
    "Opum needs Git, and this computer has no Git.",
    "Install it with:",
    "  xcode-select --install",
    "Then open a new terminal and run the Opum command again.",
    "",
    "Nothing was changed.",
    "",
  ));
  const stops = [t.SUDO, t.ALPINE, t.nodeTooOld("20.20.2", { page: t.DOWNLOAD_NODE }), t.unsupportedSystem("FreeBSD"),
    t.unsupportedArch("ia32"), t.npmNotWritable("/usr/local/lib/node_modules", "linux"), t.projectFolder("/p/npm")];
  for (const text of stops) expect(text.endsWith("\n\nNothing was changed.\n")).toBe(true);
  expect(t.projectFolder("/p/npm")).toContain(`  /p/npm\n${t.RUN_ELSEWHERE}`);
  const long = "a".repeat(64);
  const list = t.skillList([{ name: long, text: "T", installed: true, only: null, needs: null, notes: [] }]);
  expect(list).toContain(`\n  1  ${long} T  installed\nNumbers`);
});

test("2.9 to 2.11, --dry-run, help and wrong options", () => {
  expect(t.dryRun(["npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2"], ["Opum Tracker 1.0.0"])).toBe(screen(
    "Setup would run:",
    "  npm install -g --no-force --ignore-scripts @opum-ai/tasks@1.0.2",
    "Already right:",
    "  Opum Tracker 1.0.0",
    "",
  ));
  expect(t.HELP).toBe(screen(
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
    "",
  ));
  expect(
    t.unknownOption("--product") + t.unknownProduct("lore") + t.skillHeld("diagram-skills") +
      t.skillForOneAgent("yaml-lsp", "claude", "codex") + t.agentNotFound("claude") + t.NO_TERMINAL,
  ).toBe(screen(
    'opum: unknown option "--product". Run opum setup --help.',
    'opum: --products knows tasks, context, tracker and none, not "lore".',
    "opum: diagram-skills isn't offered yet. It is waiting for a version with the new command names.",
    "opum: yaml-lsp works only in Claude Code, and setup uses only Codex here.",
    "opum: --agents claude: the command claude wasn't found.",
    "opum: setup has no terminal to ask questions. Run: opum setup --yes",
    "",
  ));
});

test("the other texts of section 2, word for word", () => {
  const stop = (...text: string[]) => screen(...text, "", "Nothing was changed.", "");
  const pairs: [string, string][] = [
    [t.SUDO, stop("Please run this command again without sudo.", "Opum installs into your own folders and needs no administrator rights.")],
    [t.ALPINE, stop("Opum doesn't run on Alpine Linux yet. It needs a Linux with glibc, such as Debian, Ubuntu or Fedora.")],
    [t.unsupportedSystem("FreeBSD"), stop("Opum runs on macOS, Linux and Windows. This system is FreeBSD.")],
    [t.unsupportedArch("ia32"), stop("Opum runs on x64 and arm64 processors. This Node.js is built for ia32.")],
    [
      t.nodeTooOld("20.20.2", { command: "brew install node" }),
      stop("Opum needs Node.js 22 or newer. This computer has 20.20.2.", "Install it with:", "  brew install node", "Then open a new terminal and run the Opum command again."),
    ],
    [
      t.npmNotWritable("/usr/local/lib/node_modules", "linux"),
      stop(
        "npm can't write to its global folder:", "  /usr/local/lib/node_modules", "Give npm a folder of your own:",
        "  mkdir -p ~/.npm-global", "  npm config set prefix ~/.npm-global", '  export PATH="$HOME/.npm-global/bin:$PATH"',
        "Add the last line to your shell's profile too, so that it stays.", "This moves the folder for all of npm's global packages.",
        "Or install Node.js with a version manager such as nvm or fnm.", "Then install Opum Core there, and run the Opum command again:",
        "  npm install -g --no-force @opum-ai/core",
      ),
    ],
    [
      t.npmNotWritable("C:\\n", "win32"),
      stop(
        "npm can't write to its global folder:", "  C:\\n", "Give npm a folder of your own:", '  mkdir "$HOME\\npm-global"',
        '  npm.cmd config set prefix "$HOME\\npm-global"', '  $env:Path = "$HOME\\npm-global;$env:Path"',
        "Add that folder to Path in the Windows settings too, so that it stays.", "This moves the folder for all of npm's global packages.",
        "Or install Node.js with a version manager such as nvm or fnm.", "Then install Opum Core there, and run the Opum command again:",
        "  npm.cmd install -g --no-force @opum-ai/core",
      ),
    ],
    [
      t.alreadyInstalled("tasks", "1.0.2") + t.newerProduct("tasks", "1.0.1", "1.0.2") + t.fromElsewhere("tasks", "/p"),
      screen(
        "Opum Tasks 1.0.2 is already installed.",
        "Opum Tasks 1.0.1 is installed, and 1.0.2 is out. To update, run: opum update",
        "Opum Tasks is already installed at /p. Setup leaves it as it is.",
        "",
      ),
    ],
    [
      t.ANSWER_Y_OR_N + t.noSuchNumber("9") + t.NO_SKILLS_YET + t.NO_SKILLS_FOR_CODEX + t.STILL_DOWNLOADING.trim(),
      screen(
        "Please answer y or n.", "There is no number 9. Please try again.", "There are no extra skills to choose from yet.",
        "There are no extra skills for Codex yet.", "(still downloading)",
      ),
    ],
    [
      t.NOTHING_TO_CHANGE + t.NO_AGENT + t.SKILLS_UNREADABLE + t.coreTooOldForSkills("bun", "linux"),
      screen(
        "", "Done. Nothing had to be changed.",
        "Setup found no coding agent. After you install Claude Code or Codex, run: opum setup",
        "A desktop app alone isn't enough. Setup needs the command claude or codex.",
        "Setup can't read the list of skills from github.com right now, so it doesn't ask about skills.",
        "To add some later, run: opum setup",
        "This Opum Core is too old to read the list of skills, so setup doesn't ask about skills.",
        "To update it, run: bun add -g @opum-ai/core@latest", "",
      ),
    ],
    [t.PRODUCT_QUESTIONS.context, "Install Opum Context, your documents for people and agents? [Y/n] "],
    [t.bunQuestion("1.2.0"), "Tracker needs Bun 1.3.14 or newer. You have 1.2.0. Install a newer Bun from npm now? [Y/n] "],
    [t.found([]), "Found     no coding agent (looked for the commands claude and codex)\n"],
    [t.unknownSkill("test-skill", ["a", "b"]), 'opum: --skills doesn\'t know "test-skill". Known: a, b.\n'],
  ];
  for (const [made, plan] of pairs) expect(made).toBe(plan);
});

test("the library reaches no part of setup but its texts", () => {
  const read = (file: string) => readFileSync(join(__dirname, "..", file), "utf8");
  for (const file of ["src/cli.ts", "src/index.ts"])
    expect(read(file).match(/setup\/[a-z]+/g)?.filter((part) => part !== "setup/texts") ?? []).toEqual([]);
  expect(read("src/cli.ts")).toContain("./setup/texts.js");
});
