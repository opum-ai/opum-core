// Types for the packed-bytes smoke (OCORE-16, AST walk per OCORE-22).
import type { SpawnSyncReturns } from "node:child_process";

export const typescriptPath: string;
export function assertNodeRuntime(): void;
export function parseDiagnosticsOf(
  file: { parseDiagnostics?: readonly { start?: number }[] },
  label: string,
): readonly { start?: number }[];
export function resolveTypescriptPath(projectRoot?: string): string;
export function assertTypescriptUnder(
  projectRoot: string,
  resolvedPath: string,
): string;
export function specifiersOf(source: string, label?: string): string[];
export function isAllowedSpecifier(
  specifier: string,
  fromFile: string,
  packageDir: string,
): boolean;
export function scanFile(file: string, packageDir: string): number;
export function scanPackedTree(packageDir: string): number;
export function assertNodeOnlyTree(packageDir: string): number;
export function runPackedBin(
  packageDir: string,
  args: readonly string[],
): SpawnSyncReturns<string>;
export function verifyPackedBin(packageDir: string, version: string): void;
export function verifyPackedTarball(tarball: string, packageDir: string): number;
