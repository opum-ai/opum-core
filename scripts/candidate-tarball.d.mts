// Types for the strict candidate-tarball reader (OCORE-55).
export interface CandidateManifest {
  name: string;
  version: string;
  [key: string]: unknown;
}
export interface CandidateTarballEntry {
  name: string;
  size: number;
}
export interface ReadCandidateTarballResult {
  manifest: CandidateManifest;
  entries: CandidateTarballEntry[];
}
/** The tarball filename `npm pack` gives `<scope>/<name>@<version>`. */
export function candidateFilename(name: string, version: string): string;
/** Read the packed manifest under the strict rules; throws on an ambiguous shape. */
export function readCandidateTarball(bytes: Uint8Array): ReadCandidateTarballResult;
/** Bind the receipt identity to the manifest; throws on any mismatch. */
export function bindCandidateManifest(
  manifest: unknown,
  input?: { name?: unknown; version?: unknown; filename?: unknown },
): void;
