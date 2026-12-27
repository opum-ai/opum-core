// Types for the credential job's decisions (OCORE-18).
export const TAGS: readonly string[];
export const GRAMMAR: { readonly sha1: string; readonly sha512: string };
export function escapeCommand(value: unknown): string;
export function checkInputs(input: {
  version?: unknown;
  tag?: unknown;
  provenSha?: unknown;
  sha512?: unknown;
}): void;
export function planRelease(input: {
  version?: unknown;
  tag?: unknown;
  status?: unknown;
  distTags?: unknown;
  versions?: unknown;
}): void;
export function checkNotStaged(staged: unknown, version: string): void;
export function checkTarballManifest(manifest: unknown, version: string): void;
export function checkEnvironmentPolicy(input: { status?: unknown; policy?: unknown; branchesStatus?: unknown; branches?: unknown }): void;
