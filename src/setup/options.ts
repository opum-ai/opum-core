/** The options of `opum setup` (plan 2.10 and 2.11). Skill names are checked once the list is read. */
import * as texts from "./texts.js";
import type { AgentId, ParsedOptions, ProductId } from "./types.js";

const PRODUCTS: readonly ProductId[] = ["tasks", "context", "tracker"];
const AGENTS: readonly AgentId[] = ["claude", "codex"];

export function parseOptions(argv: readonly string[]): ParsedOptions {
  let yes = false;
  let dryRun = false;
  let help = false;
  let noAgents = false;
  let products: ProductId[] | null = null;
  let skills: "all" | string[] | null = null;
  let agents: AgentId[] | null = null;
  const refuse = (message: string): ParsedOptions => ({ ok: false, message });

  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index] as string;
    if (option === "--yes") yes = true;
    else if (option === "--dry-run") dryRun = true;
    else if (option === "--help" || option === "-h") help = true;
    else if (option === "--no-agents") noAgents = true;
    else if (option === "--products" || option === "--skills" || option === "--agents") {
      const value = argv[(index += 1)] ?? "";
      const named = [...new Set(value.split(",").map((name) => name.trim()).filter((name) => name !== ""))];
      if (named.length === 0 || value.startsWith("--")) return refuse(texts.missingList(option));
      const none = named.length === 1 && named[0] === "none";
      if (option === "--products") {
        const wrong = named.find((name) => !PRODUCTS.includes(name as ProductId));
        if (!none && wrong !== undefined) return refuse(texts.unknownProduct(wrong));
        products = none ? [] : PRODUCTS.filter((id) => named.includes(id));
      } else if (option === "--agents") {
        const wrong = named.find((name) => !AGENTS.includes(name as AgentId));
        if (wrong !== undefined) return refuse(texts.unknownAgent(wrong));
        agents = AGENTS.filter((id) => named.includes(id));
      } else skills = none ? [] : named.length === 1 && named[0] === "all" ? "all" : named;
    } else return refuse(texts.unknownOption(option));
  }
  return { ok: true, options: { yes, dryRun, help, products, skills, agents: noAgents ? [] : agents } };
}
