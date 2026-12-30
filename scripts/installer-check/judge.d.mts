/** The state of one plugin in a `plugin list --json` answer. */
export type PluginState = "installed" | "disabled" | "not installed" | "unreadable";

export function pluginState(agent: "claude" | "codex", output: string, product: string): PluginState;
export function coreVersionAgrees(expected: string, printed: string): boolean;
export function productVersionAgrees(expected: string, printed: string): boolean;
export function plainCommandRefused(expected: string, printed: string): boolean;
export function expectedChecks(name: string, options: { readonly shells: number; readonly products: number; readonly windows?: boolean; readonly npm12?: boolean }): number;
export function ranAsExpected(ran: number, expected: number): boolean;
export function skillFiles(answer: string): Map<string, string[]>;
export function mainSkillLoaded(files: readonly string[], codexHome: string, id: string): boolean;
export function isReleased(got: string, wanted: string | undefined): boolean;
