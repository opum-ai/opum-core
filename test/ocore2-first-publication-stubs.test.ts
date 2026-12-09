import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFileList,
  pack,
  readStub,
  STUB_DIRECTORIES,
  type Stub,
} from "../scripts/pack-first-publication-stubs.mjs";

/**
 * OCORE-2 (DEC-325 option A): the packer must refuse a stub that carries a
 * lifecycle `scripts` hook, a dependency, or a file the reservation does not
 * name, so the hash it prints describes the reviewed bytes and nothing else.
 * The control cases below go RED on purpose; the committed stub must stay
 * GREEN, and each refusal is proved beside that clean control.
 */

/** Writes one fixture stub root and returns it. */
async function fixtureRoot(
  directory: string,
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opum-core-stub-fixture-"));
  await mkdir(join(root, directory, "bin"), { recursive: true });
  for (const [name, contents] of Object.entries(files))
    await writeFile(join(root, directory, name), contents);
  return root;
}

const LAUNCHER_MANIFEST = JSON.stringify({
  name: "@opum-ai/core",
  version: "0.0.0",
  bin: { opum: "./bin/opum.cjs" },
});

const BIN = "#!/usr/bin/env node\nprocess.exit(1);\n";

test("the committed stub passes the reservation checks and packs to exactly its expected files", async () => {
  const destination = await mkdtemp(join(tmpdir(), "opum-core-stub-green-"));
  try {
    for (const directory of STUB_DIRECTORIES) {
      const stub = await readStub(directory);
      const packed = await pack(stub, destination);
      expect([...packed.files].sort()).toEqual([...stub.expectedFiles].sort());
      expect(packed.integrity.startsWith("sha512-")).toBe(true);
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}, 180_000);

test("a stub declaring a lifecycle script is refused, while the committed stub is accepted in the same run", async () => {
  await expect(readStub("core")).resolves.toMatchObject({
    name: "@opum-ai/core",
    version: "0.0.0",
  });
  const root = await fixtureRoot("core", {
    "package.json": JSON.stringify({
      ...JSON.parse(LAUNCHER_MANIFEST),
      scripts: { postinstall: "echo not-a-stub" },
    }),
    "README.md": "# fixture\n",
    "bin/opum.cjs": BIN,
  });
  try {
    await expect(readStub("core", { stubRoot: root })).rejects.toThrow(
      /scripts must be absent/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty scripts object is refused too: the key itself is the defect", async () => {
  const root = await fixtureRoot("core", {
    "package.json": JSON.stringify({
      ...JSON.parse(LAUNCHER_MANIFEST),
      scripts: {},
    }),
    "README.md": "# fixture\n",
    "bin/opum.cjs": BIN,
  });
  try {
    await expect(readStub("core", { stubRoot: root })).rejects.toThrow(
      /scripts must be absent/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a dependency is refused: a reservation may pull no other package in", async () => {
  const root = await fixtureRoot("core", {
    "package.json": JSON.stringify({
      ...JSON.parse(LAUNCHER_MANIFEST),
      dependencies: { "@opum-ai/context": "1.0.0" },
    }),
    "README.md": "# fixture\n",
    "bin/opum.cjs": BIN,
  });
  try {
    await expect(readStub("core", { stubRoot: root })).rejects.toThrow(
      /dependencies must be absent/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an optional dependency is refused the same way", async () => {
  const root = await fixtureRoot("core", {
    "package.json": JSON.stringify({
      ...JSON.parse(LAUNCHER_MANIFEST),
      optionalDependencies: { "@opum-ai/core-linux-x64": "0.0.0" },
    }),
    "README.md": "# fixture\n",
    "bin/opum.cjs": BIN,
  });
  try {
    await expect(readStub("core", { stubRoot: root })).rejects.toThrow(
      /optionalDependencies must be absent/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a stub carrying an extra file is refused when it is packed", async () => {
  const root = await fixtureRoot("core", {
    "package.json": LAUNCHER_MANIFEST,
    "README.md": "# fixture\n",
    "bin/opum.cjs": BIN,
    "extra.txt": "must not ship\n",
  });
  const destination = await mkdtemp(join(tmpdir(), "opum-core-stub-red-"));
  try {
    const stub = await readStub("core", { stubRoot: root });
    await expect(pack(stub, destination)).rejects.toThrow(/expected exactly/);
  } finally {
    await rm(destination, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("a directory outside the release-set table is refused", async () => {
  const root = await fixtureRoot("core-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/core-linux-x64",
      version: "0.0.0",
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(
      readStub("core-linux-x64", { stubRoot: root }),
    ).rejects.toThrow(/not in STUBS/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the file-list assertion names the file it did not expect", () => {
  const stub: Stub = {
    directory: "core",
    path: "/fixture",
    name: "@opum-ai/core",
    version: "0.0.0",
    notice: "not released yet",
    expectedFiles: ["README.md", "bin/opum.cjs", "package.json"],
  };
  expect(() =>
    assertFileList(stub, ["README.md", "bin/opum.cjs", "package.json", "extra.txt"]),
  ).toThrow(/extra\.txt/);
});
