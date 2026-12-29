/** Choices plus facts give the steps of `opum setup`, in order. Nothing is changed here. */
import { bunSuffices, PRODUCT_ORDER } from "./checks.js";
import { BUN_INSTALL_ARGS } from "./texts.js";
import type { AgentAction, AgentId, Choices, Facts, FindProduct, Plan, ProductId, ProductState, Step } from "./types.js";

/** Bun leaves a package it has already unpacked as it is, a missing file included. Only this puts it back. */
export const forced = (args: readonly string[]): readonly string[] => [...args.slice(0, -1), "--force", ...args.slice(-1)];

/** The plugin of a product, where the marketplace has one. */
export const PRODUCT_PLUGINS: Partial<Readonly<Record<ProductId, string>>> = { tasks: "opum-tasks", context: "opum-context" };

export function makePlan(facts: Facts, choices: Choices, find: FindProduct): Plan {
  const steps: Step[] = [];
  const right: ProductState[] = [];
  const leftOut: ProductId[] = [];
  const refused: ProductId[] = [];
  /** Chosen and there after the run, so their plugins are wanted. */
  const present: ProductId[] = [];

  for (const id of PRODUCT_ORDER) {
    if (!choices.products.includes(id)) continue;
    const state = facts.products.find((product) => product.id === id) as ProductState;
    if (state.kind !== "missing" && state.kind !== "broken") {
      right.push(state);
      present.push(id);
      continue;
    }
    // Another tool owns Core: the person runs its command, and the plugins follow now.
    if (!facts.manager.usable) {
      present.push(id);
      continue;
    }
    const needsBun = id === "tracker" && !bunSuffices(facts.bunVersion);
    if (needsBun && !choices.installBun) {
      leftOut.push(id);
      continue;
    }
    const found = find(id);
    if (!found.ok) {
      refused.push(id);
      continue;
    }
    if (needsBun) steps.push({ kind: "bun", args: BUN_INSTALL_ARGS });
    const args = state.kind === "broken" && found.manager === "bun" ? forced(found.args) : found.args;
    steps.push({ kind: "product", id, version: found.version, args });
    present.push(id);
  }

  // Tasks and Context never go in at two versions.
  const pair = steps.flatMap((step) => (step.kind === "product" && step.id !== "tracker" ? [step] : []));
  const outOfStep = new Set(pair.map((step) => step.version)).size > 1 ? pair.map(({ id, version }) => ({ id, version })) : [];
  for (const { id } of outOfStep) {
    steps.splice(steps.findIndex((step) => step.kind === "product" && step.id === id), 1);
    present.splice(present.indexOf(id), 1);
    refused.push(id);
  }

  for (const agent of choices.agents) {
    const names = [
      ...present.flatMap((id) => PRODUCT_PLUGINS[id] ?? []),
      ...choices.skills.filter((skill) => skill.agents.includes(agent)).map((skill) => skill.name),
    ];
    steps.push(...agentSteps(facts, agent, names));
  }
  return { steps, right, leftOut, refused, outOfStep };
}

/**
 * The marketplace first, then what the agent doesn't have yet. The marketplace
 * step adds it, or refreshes the copy that is there; with nothing to install
 * there is none.
 */
function agentSteps(facts: Facts, agent: AgentId, names: readonly string[]): Step[] {
  const state = facts.states[agent] ?? null;
  // Elsewhere, or a list of marketplaces that can't be read: nothing is touched in that agent.
  if (state?.marketplace === "elsewhere" || state?.marketplace === "unreadable") return [];
  const step = (action: AgentAction): Step => ({ kind: "agent", agent, action });
  const missing = names.filter((name) => !state?.plugins.includes(name));
  if (missing.length === 0) return [];
  return [step({ kind: "marketplace" }), ...missing.map((name) => step({ kind: "plugin", name }))];
}
