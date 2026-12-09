/**
 * The ONE Core-owned known-modules table (DEC-330 D2 A; OCORE-5 Q1 A).
 *
 * Both the launcher's bare listing and OCORE-6's pair-aware `opum update` read
 * this table, so the set of first-party modules and their legacy command
 * aliases is declared once. OCORE-5 seeds it with the two shipped modules;
 * OCORE-6 extends it with the pairing data (which modules must move together).
 * Membership and shape are DEC-330 D2's, settled by opum-doc — this is the
 * seed, not a new decision.
 */
export interface KnownModule {
  /** The module id, as typed after `opum` (e.g. `opum tasks`). */
  readonly id: string;
  /** The command the launcher runs for this module. */
  readonly command: string;
  /** The pre-rebrand command, tried when `command` is not found on PATH. */
  readonly legacyCommand?: string;
  /** The published package `opum add` installs. */
  readonly packageName: string;
  /**
   * The version-line group: modules with the same `pair` move to one exact
   * version together under `opum update` (DEC-330 D2 A). Context and Tasks
   * share one version line and release as a pair.
   */
  readonly pair: string;
}

export const KNOWN_MODULES: readonly KnownModule[] = Object.freeze([
  Object.freeze({
    id: "context",
    command: "opum-context",
    legacyCommand: "lore",
    packageName: "@opum-ai/context",
    pair: "context-tasks",
  }),
  Object.freeze({
    id: "tasks",
    command: "opum-tasks",
    legacyCommand: "quest",
    packageName: "@opum-ai/tasks",
    pair: "context-tasks",
  }),
]);
