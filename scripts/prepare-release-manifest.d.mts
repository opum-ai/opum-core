// Types for the release manifest preparation (OCORE-17).
export const RELEASE_VERSION: RegExp;
export function prepareReleaseManifest(
  manifest: Record<string, unknown>,
  version: string,
): Record<string, unknown>;
