/**
 * What the marketplace offers. Core holds no list of skills: the two plugin
 * lists and `installer.json` are read from a fresh copy of the marketplace on
 * every run. Everything in them comes from outside, so a name is checked before
 * it can reach a command or the screen, and a text before it reaches the screen.
 */
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KNOWN_MODULES } from "../modules/known-modules.js";
import { AGENT_IDS, PLUGIN_NAME, programStarter, type ProgramOptions } from "./agents.js";
import type { AgentId, ProductId, ReadSkills, Skill, SkillList } from "./types.js";

export const MARKETPLACE_URL = "https://github.com/opum-ai/opum-marketplace.git";

/** The three files as text; null when one is not there. */
export interface MarketplaceFiles {
  readonly claude: string | null;
  readonly codex: string | null;
  readonly data: string | null;
}

const LIST_FILES: Readonly<Record<AgentId, string>> = {
  claude: ".claude-plugin/marketplace.json",
  codex: ".agents/plugins/marketplace.json",
};
/** The earlier names of Tasks and Context, never offered. */
const RETIRED = ["opum-lore", "opum-quest"];
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const MOST_BYTES = 1 << 20;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (object: unknown, key: string): unknown =>
  isObject(object) && Object.hasOwn(object, key) ? object[key] : undefined;
const isText = (value: unknown, most: number): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= most && !UNPRINTABLE.test(value);

function parse(text: string | null): unknown {
  try {
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The plugin names of one list; a name that fails the pattern is dropped. */
function listed(text: string | null): ReadonlySet<string> | null {
  const plugins = own(parse(text), "plugins");
  if (!Array.isArray(plugins)) return null;
  return new Set(
    plugins
      .map((plugin) => own(plugin, "name"))
      .filter((name): name is string => typeof name === "string" && PLUGIN_NAME.test(name)),
  );
}

/** The remarks for agents Core knows, or null when one of them is unusable. */
function notesOf(entry: Json): Skill["notes"] | null {
  const notes = own(entry, "notes") ?? {};
  if (!isObject(notes)) return null;
  const result: Partial<Record<AgentId, string>> = {};
  for (const agent of AGENT_IDS) {
    const note = own(notes, agent);
    if (note === undefined) continue;
    if (!isText(note, 80)) return null;
    result[agent] = note;
  }
  return result;
}

export function readSkillList(files: MarketplaceFiles): SkillList {
  const data = parse(files.data);
  const version = own(data, "schemaVersion");
  if (typeof version === "number" && version > 1) return { kind: "core-too-old" };
  const lists = { claude: listed(files.claude), codex: listed(files.codex) };
  const { claude, codex } = lists;
  const entries = own(data, "skills");
  if (version !== 1 || claude === null || codex === null || !isObject(entries))
    return { kind: "unreadable" };

  const products = KNOWN_MODULES.map((module) => `opum-${module.id}`);
  const skills: Skill[] = [];
  const noDetails: string[] = [];
  for (const name of [...new Set([...claude, ...codex])].sort()) {
    if (RETIRED.includes(name) || products.includes(name)) continue;
    const entry = own(entries, name);
    if (!isObject(entry)) {
      noDetails.push(name);
      continue;
    }
    // Held back for everyone, whatever else the entry says; listed so that
    // `--skills` can say so.
    const held = Object.hasOwn(entry, "hold");
    const text = own(entry, "text");
    const needs = own(entry, "needs");
    const agents = own(entry, "agents");
    const notes = notesOf(entry);
    const usable = isText(text, 60) && (needs === undefined || isText(needs, 60)) && Array.isArray(agents) && notes !== null;
    if (!usable && !held) {
      noDetails.push(name);
      continue;
    }
    // An agent Core doesn't know is passed over.
    const offered = AGENT_IDS.filter((agent) => Array.isArray(agents) && agents.includes(agent) && lists[agent]?.has(name));
    if (offered.length === 0 && !held) continue;
    skills.push({
      name,
      text: isText(text, 60) ? text : "",
      needs: isText(needs, 60) ? needs : null,
      agents: offered,
      notes: notes ?? {},
      held,
    });
  }

  const productNotes: Partial<Record<ProductId, Skill["notes"]>> = {};
  for (const module of KNOWN_MODULES) {
    const entry = own(own(data, "products"), `opum-${module.id}`);
    const notes = isObject(entry) ? notesOf(entry) : null;
    if (notes !== null) productNotes[module.id as ProductId] = notes;
  }
  const oldest: Partial<Record<AgentId, string>> = {};
  for (const agent of AGENT_IDS) {
    const least = own(own(data, "minVersions"), agent);
    if (isText(least, 20) && /^\d+\.\d+\.\d+$/.test(least)) oldest[agent] = least;
  }
  return { kind: "read", skills, productNotes, withoutDetails: noDetails, oldest };
}

/** A plain file of a sensible size, or null. */
function readPlain(file: string): string | null {
  try {
    const found = lstatSync(file);
    return found.isFile() && found.size <= MOST_BYTES ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * Read the marketplace from a new shallow clone, which is removed again. It
 * never throws: the products are installed whether or not this works.
 */
export function createSkillReader(options: ProgramOptions): ReadSkills {
  const start = options.start ?? programStarter(options);
  return async () => {
    let folder: string | undefined;
    try {
      folder = mkdtempSync(join(tmpdir(), "opum-marketplace-"));
      const cloned = await start("git", ["clone", "--quiet", "--depth", "1", "--", MARKETPLACE_URL, folder], {
        timeoutMs: 15_000,
      });
      if (cloned.outcome === "stopped") return { kind: "stopped" };
      if (cloned.outcome !== "done") return { kind: "unreadable" };
      return readSkillList({
        claude: readPlain(join(folder, LIST_FILES.claude)),
        codex: readPlain(join(folder, LIST_FILES.codex)),
        data: readPlain(join(folder, "installer.json")),
      });
    } catch {
      return { kind: "unreadable" };
    } finally {
      try {
        if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
      } catch {
        // A copy left in the temporary folder is no reason to stop.
      }
    }
  };
}
