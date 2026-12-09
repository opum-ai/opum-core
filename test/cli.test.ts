import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { main, packageVersion, type CliIo } from "../src/cli.js";

const root = join(__dirname, "..");

function memoryIo(): CliIo & { out: string; err: string } {
  const io = {
    out: "",
    err: "",
    stdout: { write: (chunk: string) => void (io.out += chunk) },
    stderr: { write: (chunk: string) => void (io.err += chunk) },
  };
  return io;
}

test("packageVersion reads the version from package.json", () => {
  const manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { version: string };
  expect(packageVersion()).toBe(manifest.version);
});

test("bare opum and --help print the usage and exit 0", () => {
  for (const argv of [[], ["--help"], ["-h"]]) {
    const io = memoryIo();
    expect(main(argv, io)).toBe(0);
    expect(io.out).toContain("Usage: opum");
    expect(io.err).toBe("");
  }
});

test("--version prints the package version and exits 0", () => {
  const io = memoryIo();
  expect(main(["--version"], io)).toBe(0);
  expect(io.out).toBe(`${packageVersion()}\n`);
});

test("list exits 0 and names no modules on a fresh install", () => {
  const io = memoryIo();
  expect(main(["list"], io)).toBe(0);
  expect(io.out).toContain("no modules installed");
});

test("an unimplemented installer command exits 2 and writes to stderr", () => {
  for (const command of ["add", "update", "remove"]) {
    const io = memoryIo();
    expect(main([command], io)).toBe(2);
    expect(io.err).toContain("not implemented");
    expect(io.out).toBe("");
  }
});

test("an unknown command exits 2 and prints the usage to stderr", () => {
  const io = memoryIo();
  expect(main(["nonsense"], io)).toBe(2);
  expect(io.err).toContain("unknown command 'nonsense'");
  expect(io.err).toContain("Usage: opum");
});
