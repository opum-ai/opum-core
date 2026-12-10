// Types for the packed-bytes smoke (OCORE-16), exercised by its test.
import type { SpawnSyncReturns } from "node:child_process";

export function assertNodeRuntime(): void;
export function specifiersOf(source: string): string[];
export function isAllowedSpecifier(
  specifier: string,
  fromFile: string,
  packageDir: string,
): boolean;
export function scanPackedTree(packageDir: string): number;
export function assertNodeOnlyTree(packageDir: string): number;
export function runPackedBin(
  packageDir: string,
  args: readonly string[],
): SpawnSyncReturns<string>;
export function verifyPackedBin(packageDir: string, version: string): void;
