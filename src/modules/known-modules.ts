/**
 * The ONE Core-owned known-modules table (DEC-330 D2 A; OCORE-5 Q1 A).
 *
 * Both the launcher's bare listing and OCORE-6's pair-aware `opum update` read
 * this table, so the set of first-party modules and their legacy command
 * aliases is declared once. OCORE-5 seeds it with the two shipped modules;
 * OCORE-6 extends it with the pairing data (which modules must move together);
 * OCORE-64 adds Opum Tracker as a one-member version-line group with no legacy
 * alias, ruled by opum-doc (an ODOC-674 note, opum-ai/opum-doc#2452 at
 * 930a9845): `pair` stays required and every module stays in exactly one group.
 * Membership and shape are settled by opum-doc (DEC-330 D2 and its later
 * rulings) — this table records them, not a new decision.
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
   * share one version line and release as a pair. A module that releases on
   * its own version line is a singleton group of one (`tracker`), so every
   * module stays in exactly one group (OCORE-64 ruling).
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
  // Opum Tracker releases on its own version line: a one-member version-line
  // group with no legacy alias (OCORE-64 ruling; DEC-336 (a4)).
  Object.freeze({
    id: "tracker",
    command: "opum-tracker",
    packageName: "@opum-ai/tracker",
    pair: "tracker",
  }),
]);
