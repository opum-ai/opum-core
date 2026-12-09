// Types for the first-publication stub packer (OCORE-2).

export interface Stub {
  readonly directory: string;
  readonly path: string;
  readonly name: string;
  readonly version: string;
  readonly notice: string;
  readonly expectedFiles: readonly string[];
}

export interface PackedStub {
  readonly tarball: string;
  readonly integrity: string;
  readonly files: readonly string[];
}

export interface StubSpec {
  readonly directory: string;
  readonly kind: "launcher" | "platform";
}

export const LAUNCHER: string;
export const LAUNCHER_DIRECTORY: string;
export const RESERVED_VERSION: string;
export const LAUNCHER_NOTICE: string;
export const PLATFORM_NOTICE: string;
export const REGISTRY_PINS: readonly string[];
export const EXPECTED_FILES: Readonly<Record<"launcher" | "platform", readonly string[]>>;
export const STUBS: readonly StubSpec[];
export const STUB_DIRECTORIES: readonly string[];

export function publishArgs(tarball: string): string[];
export function deprecateArgs(name: string, notice: string): string[];
export function readStub(
  directory: string,
  options?: { readonly stubRoot?: string },
): Promise<Stub>;
export function pack(stub: Stub, destination: string): Promise<PackedStub>;
export function assertFileList(
  stub: Stub,
  files: readonly string[],
): void;
