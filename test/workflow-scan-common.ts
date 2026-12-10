// Shared by the workflow scanners (OCORE-20b2, C). A LEAF: it imports nothing from the scanners, so
// release-workflow-scan.ts can import release-verify-scan.ts (and scan the real file) without a cycle.

/** The only actions the publish job may run, at their pinned SHAs: an arbitrary pinned action can declare runs.pre, which would run before the first step with id-token. */
export const PUBLISH_USES = [
  "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
  "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444",
  "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
];
/** The actions release-verify.yml may run: the publish list without download-artifact. */
export const VERIFY_USES = PUBLISH_USES.filter((uses) => !uses.startsWith("actions/download-artifact"));
export const canon = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/**
 * Duplicate mapping keys, merge keys and anchors or aliases in the raw text. Bun.YAML keeps the
 * LAST of two equal keys silently, so a second `publish:` or `steps:` would replace the reviewed
 * one; the parsed document cannot see it, so this reads the lines. Block scalars are skipped.
 */
export function yamlKeyProblems(source: string): string[] {
  const problems: string[] = [];
  const frames: Array<{ col: number; keys: Set<string> }> = [];
  let block = -1;
  source.split("\n").forEach((raw, n) => {
    const line = raw.replace(/\s+$/, "");
    const indent = line.length - line.trimStart().length;
    if (block >= 0) {
      if (line === "" || indent > block) return;
      block = -1;
    }
    if (/^\s*(#|$)/.test(line)) return;
    let col = indent;
    let rest = line.trimStart();
    let fresh = false;
    while (rest.startsWith("- ")) {
      col += 2;
      rest = rest.slice(2).trimStart();
      fresh = true;
    }
    if (/(^|[:\s])[&*][\w-]+/.test(rest.replace(/\$\{\{.*?\}\}/g, "").replace(/(["']).*?\1/g, ""))) problems.push(`line ${n + 1}: a YAML anchor or alias`);
    const rawKey = /^("[^"]*"|'[^']*'|[^\s#'"][^:]*?):(\s|$)/.exec(rest)?.[1];
    if (rawKey === undefined) return;
    const key = rawKey.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    if (key === "<<") problems.push(`line ${n + 1}: a << merge key`);
    while (frames.length && frames[frames.length - 1]!.col > col) frames.pop();
    if (fresh || frames.length === 0 || frames[frames.length - 1]!.col < col) {
      while (fresh && frames.length && frames[frames.length - 1]!.col >= col) frames.pop();
      frames.push({ col, keys: new Set() });
    }
    const top = frames[frames.length - 1]!;
    if (top.keys.has(key)) problems.push(`line ${n + 1}: duplicate key ${key}`);
    top.keys.add(key);
    if (/:\s*[|>][+-]?\d*\s*$/.test(rest)) block = col;
  });
  return problems;
}
