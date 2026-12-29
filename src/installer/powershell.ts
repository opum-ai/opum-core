/**
 * OCORE-93: the ONE watcher `opum setup` and `opum update` share. It wraps the
 * `io` one run writes through, recognises a printed command for the person by
 * the rule below, and `end()` — once, at the very end of the run, after a
 * failure or a Ctrl-C too — adds the PowerShell line to the stream that
 * carried the last such command, when the platform is win32 and the installed
 * `opum` is a .cmd file. `opum add` and `opum list` stay as they are.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { commandFolder } from "./commands-answer.js";
import type { InstallerDeps, InstallerIo } from "./install.js";
import { findExecutable } from "../launcher/presence.js";
import { POWERSHELL } from "../setup/texts.js";

/**
 * THE rule for a printed command: `opum` stands with one of its subcommands —
 * at the start of a line (the lines to copy), right after `run` or `run:`
 * (where texts.wrap can fold a line break in between, so the whitespace here
 * crosses lines), or after a backtick (the `opum add` that names a pre-rebrand
 * package's successor) — and the subcommand is not followed by `--help`. So it
 * finds `opum setup`, `opum update`, `opum add <id>`, `opum tracker`,
 * `opum tasks init` and `opum context migrate`, and it leaves out the help
 * ("Usage: opum setup [options]", "Run opum setup --help.") and every place
 * that only names the word or a marketplace: "The marketplace named opum
 * in ...", "another opum first", "claude plugin ... update opum",
 * "opum: opum add and opum update work with npm and bun ...".
 */
const COPY_LINE = /^[^\S\n]*opum\s+(?:setup|update|add|list|remove|tasks|context|tracker)\b(?!\s+--help\b)/gm;
const AFTER_RUN = /\brun:?\s+opum\s+(?:setup|update|add|list|remove|tasks|context|tracker)\b(?!\s+--help\b)/gim;
const IN_BACKTICKS = /`opum\s+(?:setup|update|add|list|remove|tasks|context|tracker)\b(?!\s+--help\b)/g;
const RULES: readonly RegExp[] = [COPY_LINE, AFTER_RUN, IN_BACKTICKS];

/**
 * Whether the text holds a printed `opum` command, by the rule above. `after`
 * names where a write began in the text: only a match that reaches past it
 * counts as printed by that write.
 */
export function hasOpumCommand(text: string, after = 0): boolean {
  return RULES.some((rule) => {
    rule.lastIndex = 0;
    let found: RegExpExecArray | null;
    while ((found = rule.exec(text)) !== null) {
      if (found.index + found[0].length > after) return true;
      if (found.index === rule.lastIndex) rule.lastIndex += 1;
    }
    return false;
  });
}

/**
 * The thin wrapper round the streams of one run. `end()` must be called once
 * when the run is over, however it ended; nothing here changes an exit code.
 */
export function watchOpum<I extends InstallerIo>(
  io: I,
  platform: NodeJS.Platform,
  isCmd: () => boolean,
): I & { readonly end: () => void } {
  let seen = false;
  let done = false;
  let last: InstallerIo["stdout"] | null = null;
  let text = "";
  const watch = (out: InstallerIo["stdout"]): InstallerIo["stdout"] => ({
    write: (chunk: string) => {
      text += chunk;
      // Only a match that reaches into this chunk is printed by it, so `last`
      // stays the stream of the most recent command, not of any later write.
      if (hasOpumCommand(text, text.length - chunk.length)) {
        seen = true;
        last = out;
      }
      out.write(chunk);
    },
  });
  return {
    ...io,
    stdout: watch(io.stdout),
    stderr: watch(io.stderr),
    end: () => {
      if (done) return;
      done = true;
      if (platform === "win32" && seen && last !== null && isCmd()) last.write(`\n${POWERSHELL}\n`);
    },
  };
}

/**
 * opum is not on PATH: the installed command lies in the manager's own command
 * folder — `opum.cmd` from npm, `opum.exe` from Bun or Volta (setup knows the
 * folder as `pathFolder`). When nothing is known, the answer is no.
 */
export function opumCmdInManagerFolder(installer: InstallerDeps, platform: NodeJS.Platform): boolean {
  const detection = installer.detect();
  if (!detection.ok) return false;
  const root = installer.globalRoot(detection.manager);
  return root !== null && existsSync(join(commandFolder(detection.manager, root, platform), "opum.cmd"));
}

/** The real lookups for the `opum` of this machine: on PATH, or in the manager's folder. */
export function installedOpumIsCmd(platform: NodeJS.Platform, installer: InstallerDeps): boolean {
  const found = findExecutable("opum", { platform });
  return found === null ? opumCmdInManagerFolder(installer, platform) : /\.cmd$/i.test(found);
}
