// Types for the release version grammar (OCORE-79).
export const RELEASE_VERSION: RegExp;
export const VERSION_FORM: string;
export function isReleaseVersion(version: unknown): boolean;
export function isRc(version: string): boolean;
export function committedVersionProblems(version: unknown, manifest: unknown): string[];
export function isHigher(a: string, b: string): boolean;
