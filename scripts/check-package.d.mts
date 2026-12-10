// Types for the package-content check (OCORE-3), exercised by the OCORE-11
// private-guard test.

export const EXPECTED_FILES: readonly string[];

export function assertFileList(files: readonly string[]): void;
export function assertManifest(
  manifest: Record<string, unknown>,
  options?: { release?: string },
): void;
