// Types for G3, the read-only attestation bind (OCORE-19, DEC-331 (a5)).
export const RELEASE_PACKAGE: string;
export const RELEASE_REPOSITORY: string;
export const CONTROL: { readonly spec: string; readonly repository: string; readonly commit: string };
export const SLSA_PREDICATE_TYPE: string;
export const REFUSAL: Readonly<{
  NO_ATTESTATION: "no-attestation";
  PREDICATE_TYPE: "predicate-type";
  REPOSITORY: "repository";
  COMMIT: "commit";
  SUBJECT: "subject";
  EXPECTATION: "expectation";
  READ: "read";
}>;
export type Verdict = { ok: true } | { ok: false; refusal: string; problem: string };
export interface BindingInput {
  document?: unknown;
  expectedRepository?: unknown;
  expectedCommit?: unknown;
  spec?: unknown;
  expectedIntegrity?: unknown;
}
export function sriToHex(sri: unknown): string | null;
export function purlFor(spec: unknown): string | null;
export function checkBinding(input: BindingInput): Verdict;
export function fetchRegistryJson(url: string): Promise<any>;
export function registryUrls(spec: string): { version: string; attestation: string } | null;
export function readSpec(
  spec: string,
  fetchJson: (url: string) => Promise<any>,
): Promise<{ ok: true; integrity: unknown; document: unknown } | { ok: false; refusal: string; problem: string }>;
export function verify(input: {
  releaseSpec?: unknown;
  provenSha?: unknown;
  fetchJson?: (url: string) => Promise<any>;
  bindingCheck?: (input: BindingInput) => Verdict;
}): Promise<{ code: number; lines: string[] }>;
