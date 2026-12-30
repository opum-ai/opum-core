// The pure rules of the installer check, kept here so they can be tested with
// made-up outputs of Claude Code and Codex. Nothing here reads or starts
// anything; run.mjs reports with them.
//
// `plugin list --json` answers an object whose `installed` array holds one
// entry per installed plugin. Claude Code names the plugin in `id`, Codex in
// `pluginId`; src/setup/agents.ts (function `installed`) shows both shapes.

/** Exactly the approved fingerprint; without one to compare with, never. */
export function isReleased(got, wanted) {
  return typeof wanted === "string" && wanted !== "" && got === wanted;
}

/**
 * The state of one product's plugin (`tasks` is `opum-tasks@opum`) in a
 * `plugin list --json` answer: "installed" only
 * for an entry with the right id, not in a project's or local scope, and not
 * disabled. An answer that can't be read (empty, or not JSON, or no `installed`
 * array) never answers "installed".
 */
export function pluginState(agent, output, product) {
  if (typeof output !== "string" || output.trim() === "") return "unreadable";
  let answer;
  try {
    answer = JSON.parse(output);
  } catch {
    return "unreadable";
  }
  const list =
    Array.isArray(answer) ? answer : answer !== null && typeof answer === "object" ? answer["installed"] : null;
  if (!Array.isArray(list)) return "unreadable";
  const entry = list.find((one) => {
    if (one === null || typeof one !== "object") return false;
    const id = agent === "claude" ? one["id"] : one["pluginId"];
    return id === `opum-${product}@opum`;
  });
  if (entry === undefined) return "not installed";
  // A plugin of one project is not installed for the user.
  if (entry["scope"] === "project" || entry["scope"] === "local") return "not installed";
  return entry["enabled"] === false ? "disabled" : "installed";
}

/** The version `opum --version` must print: the expected one as its first line. */
export function coreVersionAgrees(expected, printed) {
  if (typeof printed !== "string") return false;
  const first = printed.trim().split(/\r?\n/)[0] ?? "";
  return first.trim() === expected;
}

/** The version `opum <id> --version` must print: the published one, never an empty answer. */
export function productVersionAgrees(expected, printed) {
  return typeof printed === "string" && printed.trim() !== "" && printed.includes(expected);
}

/** With the settings Windows ships, a bare `opum --version` never prints the version. */
export function plainCommandRefused(expected, printed) {
  return typeof printed === "string" && !printed.includes(expected);
}

/**
 * The checks one scenario must run, counted from its shape: how many times
 * `same`, `holds` and `report` are called when every step runs to its end. It
 * depends on the number of shells, products and agents, so a scenario that
 * silently skips checks fails the comparison at its end.
 */
export function expectedChecks(name, { shells, products, windows, npm12 }) {
  const listedPerAgent = 1 + 2 * products; // exit code, and per product: its state and its files
  const works = 2 + 2 * products; // per command: exit code and the printed version
  const doneWords = 3 + products; // "Done.", each product named, and no failure words
  switch (name) {
    case "yes": // every shell, and the second run
      return shells * (1 + doneWords + works + 2 * listedPerAgent) + (1 + doneWords + 2 + 1 + 1);
    case "agents": // three worlds: claude, codex, none
      return 3 * (1 + doneWords + works) + 2 * listedPerAgent;
    case "stalled":
      return 4;
    case "update": // old products (13), Core replaced / products kept (17), and with npm 12 on Windows its files, once in each
      return 13 + 17 + (npm12 ? 2 : 0);
    case "typed": // the fixed questions and answers, and both stops
      return 15 + products;
    case "tracker":
      return 9;
    case "bun": // the seed (1), the replacing run (2), the command and setup (3), the kept
      return 15; // package and no npm Core (2), the second run (4), the repair (3)
    case "broken":
      return 12;
    case "site":
      return 4;
    case "settings": // Windows only: per shell, opum.cmd (exit code, version), npm.cmd, and the control
      return windows ? 1 + shells * 4 : 0;
    default:
      return 0;
  }
}

/** Whether a scenario ran exactly its expected number of checks. */
export function ranAsExpected(ran, expected) {
  return ran === expected;
}

/**
 * The skills in the answer of `codex debug prompt-input`, by plugin, each with its whole path. Codex
 * writes `- opum-tasks:tasks: … (file: r1/tasks/SKILL.md)` and the folder of r1 once above the list.
 */
export function skillFiles(answer) {
  const found = new Map();
  let texts;
  try {
    const all = [];
    const walk = (value) => {
      if (typeof value === "string") all.push(value);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(JSON.parse(answer));
    texts = all.join("\n");
  } catch {
    return found;
  }
  const roots = new Map([...texts.matchAll(/^- `(r\d+)` = `([^`]+)`/gm)].map(([, name, folder]) => [name, folder]));
  for (const [, plugin, file] of texts.matchAll(/^- ([\w-]+):[\w-]+:.*\(file: ([^)]+)\)\s*$/gm)) {
    const [, root, rest] = /^(r\d+)[\\/](.*)$/.exec(file) ?? [];
    const whole = root !== undefined && roots.has(root) ? `${roots.get(root)}/${rest}` : file;
    found.set(plugin, [...(found.get(plugin) ?? []), whole]);
  }
  return found;
}

/**
 * Whether Codex loaded a product's main skill from our plugin in this Codex home. One loaded skill
 * isn't enough: opum-tasks has two, and a skill of the same name can lie elsewhere.
 */
export function mainSkillLoaded(files, codexHome, id) {
  const plain = (path) => path.replaceAll("\\", "/");
  const place = `${plain(codexHome)}/plugins/cache/opum/opum-${id}/`;
  return files.map(plain).some((file) => file.startsWith(place) && file.endsWith(`/skills/${id}/SKILL.md`));
}
