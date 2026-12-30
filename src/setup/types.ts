/**
 * The interfaces between the parts of `opum setup` (plan section 3.1):
 * run, options, checks, plan, questions, agents and skills. Types only.
 *
 * Who knows what: `questions.ts` knows the terminal and nothing of npm or the
 * agents; `agents.ts` and `skills.ts` know the agents and the marketplace and
 * write nothing to the terminal; `run.ts` puts them together and prints, with
 * the words of `texts.ts`.
 */
import type { AddPlan, InstallerDeps, InstallerIo } from "../installer/install.js";
import type { UsableManager } from "../installer/package-manager.js";
import type { AsyncStartResult, NeverForce } from "../launcher/start-program.js";

export type ProductId = "tasks" | "context" | "tracker";
export type AgentId = "claude" | "codex";
/** A manager that owns Core and that setup can't install with. */
export type OtherTool = "pnpm" | "yarn" | "volta";

/**
 * A stop (Ctrl-C) that one part saw and has to pass on. On this result run.ts
 * starts nothing new and ends with 130.
 */
export interface Stopped {
  readonly kind: "stopped";
}

// ---- options.ts ------------------------------------------------------------

export interface SetupOptions {
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly help: boolean;
  /** `--products`; null when not given, empty for `none`. */
  readonly products: readonly ProductId[] | null;
  /** `--skills`; null when not given, empty for `none`. */
  readonly skills: "all" | readonly string[] | null;
  /** `--agents`; null when not given (every agent found), empty for `--no-agents`. */
  readonly agents: readonly AgentId[] | null;
}

/** A wrong option ends with exit 2 and this line, and nothing is changed. */
export type ParsedOptions =
  | { readonly ok: true; readonly options: SetupOptions }
  | { readonly ok: false; readonly message: string };

// ---- checks.ts -------------------------------------------------------------

export interface SystemFacts {
  readonly platform: NodeJS.Platform;
  /** The name a person reads: `macOS`, `Linux`, `Windows`. */
  readonly os: string;
  readonly arch: string;
  readonly nodeVersion: string;
}

export type ProductState =
  | { readonly id: ProductId; readonly kind: "missing" }
  | { readonly id: ProductId; readonly kind: "installed"; readonly version: string }
  | { readonly id: ProductId; readonly kind: "outdated"; readonly version: string; readonly latest: string }
  /** It came from another tool; setup leaves it. */
  | { readonly id: ProductId; readonly kind: "elsewhere"; readonly path: string }
  /** In the global folder, but not all there: setup installs it again without asking. */
  | { readonly id: ProductId; readonly kind: "broken" };

export interface AgentFound {
  readonly id: AgentId;
  /** Null when `--version` gave no exact version. */
  readonly version: string | null;
  /** The command found on PATH. */
  readonly path: string;
}

export interface EarlierCommand {
  readonly command: "lore" | "quest";
  readonly version: string;
}

export interface Facts {
  readonly system: SystemFacts;
  readonly coreVersion: string;
  readonly newerCore: string | null;
  readonly manager:
    | { readonly usable: true; readonly name: UsableManager; readonly version: string }
    | { readonly usable: false; readonly name: OtherTool; readonly version: string };
  readonly gitVersion: string;
  /** One per product, in the order they are asked about. */
  readonly products: readonly ProductState[];
  /** Null when there is no Bun. */
  readonly bunVersion: string | null;
  readonly agents: readonly AgentFound[];
  /** What each found agent already has; null when its lists can't be read. */
  readonly states: Partial<Readonly<Record<AgentId, AgentState | null>>>;
  readonly earlier: readonly EarlierCommand[];
  /** The folder to add to PATH; null when `opum` is on PATH. */
  readonly pathFolder: string | null;
  /** Another Core's `opum` comes before this one in PATH. */
  readonly otherOpum?: { readonly path: string; readonly folder: string } | null;
}

/** A check that stops setup ends with exit 6 and its text. */
export type CheckResult =
  | { readonly ok: true; readonly facts: Facts }
  | { readonly ok: false; readonly message: string }
  /** run.ts starts nothing new and ends with 130. */
  | ({ readonly ok: false } & Stopped);

/** What the checks read from this machine. Stand-ins replace it in tests. */
export interface Probe {
  system(): SystemFacts & {
    /** False on a Linux without glibc, such as Alpine. */
    readonly glibc: boolean;
    /** Started with sudo by a normal user. */
    readonly sudo: boolean;
    /** `ID` and `ID_LIKE` of /etc/os-release, empty elsewhere. */
    readonly linuxIds: readonly string[];
  };
  /** The version a program on PATH names, or null when it isn't there. */
  version(command: "git" | "npm" | "bun" | "opum" | OtherTool): string | null;
  onPath(command: string): boolean;
  writable(folder: string): boolean;
  /** True when the folder lies inside the project folder setup was started in. */
  inProject(folder: string): boolean;
  coreVersion(): string;
  /** Where the command lies that PATH finds first, or null. */
  where(command: "bun" | "opum"): string | null;
  /** The package's folder is there, whole or not. */
  present(root: string, name: string): boolean;
  /**
   * Where the manager's global commands lie, as the installer finds it (Bun is
   * asked); null when it can't be told. The real probe knows; a stand-in that
   * leaves it out gets the usual place by the shape of the root.
   */
  commandFolder?(manager: UsableManager, root: string): string | null;
  /** The folder is a link, as `npm link` makes it. */
  linked?(folder: string): boolean;
  /**
   * The version of a global package that is all there: its manifest, its entry
   * files, its commands and its program for this platform. Null otherwise.
   */
  wholeVersion(manager: "npm" | "bun", root: string, name: string): string | null;
}

export interface CheckDeps {
  readonly probe: Probe;
  readonly installer: InstallerDeps;
  readonly agents: Agents;
}

// ---- plan.ts ---------------------------------------------------------------

/** What the person, `--yes` or the options chose. */
export interface Choices {
  readonly products: readonly ProductId[];
  /** Tracker was chosen, Bun is missing or too old, and the answer was yes. */
  readonly installBun: boolean;
  readonly skills: readonly Skill[];
  readonly agents: readonly AgentId[];
}

/** `planAdd` for one product; its refusal is already written when it says no. */
export type FindProduct = (id: ProductId) => AddPlan;

export type Step =
  /** `args` are for the manager, as `planAdd` gave them. */
  | { readonly kind: "product"; readonly id: ProductId; readonly version: string; readonly args: readonly string[] }
  | { readonly kind: "bun"; readonly args: readonly string[] }
  | { readonly kind: "agent"; readonly agent: AgentId; readonly action: AgentAction };

export interface Plan {
  /** In the order they run. */
  readonly steps: readonly Step[];
  /** Chosen and already there. */
  readonly right: readonly ProductState[];
  /** Tracker without Bun. */
  readonly leftOut: readonly ProductId[];
  /** These count as not installed. */
  readonly refused: readonly ProductId[];
  /** Tasks and Context to install, at different registry versions: both are refused. */
  readonly outOfStep: readonly { readonly id: ProductId; readonly version: string }[];
}

// ---- questions.ts ----------------------------------------------------------

export interface PickItem {
  readonly name: string;
  /** Keeps its number, and can't be chosen again. */
  readonly installed: boolean;
}

/** Null means stopped: Ctrl-C, Ctrl-D, or the terminal closed. */
export interface Questions {
  /** Ask until the answer is y, yes, n, no or Enter (which is yes). */
  confirm(question: string): Promise<boolean | null>;
  /** Show `list`, then ask until numbers, names, `all` or Enter; gives the names. */
  pick(list: string, items: readonly PickItem[]): Promise<readonly string[] | null>;
  /**
   * Must be called before any program is started: while the terminal is read,
   * Ctrl-C is not a signal. The next question opens it again. "stopped" says a
   * stop came after the last answer: run.ts starts nothing new and ends with 130.
   */
  close(): "closed" | "stopped";
}

// ---- agents.ts -------------------------------------------------------------

export type AgentAction =
  | { readonly kind: "marketplace" }
  /** A plugin of the `opum` marketplace, by its full name. */
  | { readonly kind: "plugin"; readonly name: string };

export type ActionResult =
  /**
   * `alsoUpdated`: the marketplace action changed the version of a plugin of
   * `opum` that was installed before (Codex does, Claude Code does not).
   */
  | { readonly kind: "done"; readonly alsoUpdated?: boolean }
  | { readonly kind: "failed"; readonly tries: number }
  | { readonly kind: "timed-out"; readonly tries: number }
  /** A marketplace named `opum` points elsewhere and is left alone. */
  | { readonly kind: "elsewhere" }
  /** The agent's marketplaces can't be listed, so nothing was done in it. */
  | { readonly kind: "unreadable" }
  /**
   * The add of the marketplace failed or timed out, and the list read again
   * shows no marketplace of ours: setup asks for no plugin of this agent.
   */
  | { readonly kind: "no-marketplace"; readonly timedOut: boolean; readonly tries: number }
  | Stopped;

export interface AgentState {
  /**
   * "unreadable": the agent's marketplaces can't be listed. Setup does nothing
   * in that agent: no add, no refresh, no plugin.
   */
  readonly marketplace: "added" | "missing" | "elsewhere" | "unreadable";
  /** Names of the installed plugins of the `opum` marketplace. */
  readonly plugins: readonly string[];
}

export interface Agents {
  /** On "stopped" run.ts starts nothing new and ends with 130. */
  find(): Promise<{ readonly kind: "found"; readonly agents: readonly AgentFound[] } | Stopped>;
  /**
   * Null when the list of plugins can't be read; setup then just installs. On "stopped"
   * run.ts starts nothing new and ends with 130.
   */
  state(agent: AgentFound): Promise<AgentState | null | Stopped>;
  /** The command a person would type: for `--dry-run` and to try again. */
  command(agent: AgentId, action: AgentAction): string;
  /** Run it. `slow` is called once when it takes longer than 15 seconds. */
  run(agent: AgentFound, action: AgentAction, slow: () => void): Promise<ActionResult>;
}

// ---- skills.ts -------------------------------------------------------------

export interface Skill {
  readonly name: string;
  readonly text: string;
  readonly needs: string | null;
  /** Where the lists and its entry both offer it. */
  readonly agents: readonly AgentId[];
  readonly notes: Partial<Readonly<Record<AgentId, string>>>;
  /** Not offered yet, to anyone. */
  readonly held: boolean;
}

export type SkillList =
  | {
      readonly kind: "read";
      /** In the order they are numbered. Product plugins are not among them. */
      readonly skills: readonly Skill[];
      /** In the marketplace, with no entry or a wrong one. */
      readonly withoutDetails: readonly string[];
      /** The oldest version of each agent the plugins work in, when the marketplace says. */
      readonly oldest?: Partial<Readonly<Record<AgentId, string>>>;
      readonly productNotes: Partial<Readonly<Record<ProductId, Partial<Readonly<Record<AgentId, string>>>>>>;
    }
  | { readonly kind: "unreadable" }
  /** `schemaVersion` is newer than this Core knows. */
  | { readonly kind: "core-too-old" }
  /** run.ts starts nothing new and ends with 130. */
  | Stopped;

export type ReadSkills = () => Promise<SkillList>;

// ---- run.ts ----------------------------------------------------------------

export interface SetupIo extends InstallerIo {
  /** True when input and output are both terminals, so setup may ask. */
  readonly terminal: boolean;
}

export interface SetupDeps extends CheckDeps {
  /**
   * Plan the start of an npm or bun install, its output kept. Planning
   * may block, so all are planned before anything runs side by side.
   */
  prepareInstall(manager: UsableManager, args: readonly string[], watch: NeverForce): () => Promise<AsyncStartResult>;
  readonly readSkills: ReadSkills;
  openQuestions(): Questions;
}
