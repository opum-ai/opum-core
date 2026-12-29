import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InstallerDeps } from "../src/installer/install.js";
import { realProbe, runChecks } from "../src/setup/checks.js";

// OCORE-85: "installed" looks at what npm writes on this system, so this runs on all three.
// Where npm puts things: a `.cmd` beside `node_modules` and an `.exe` program on Windows.

test("the real checks look at the files: package, command and platform program", async () => {
  const windows = process.platform === "win32";
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ocore85-native-")));
  try {
    const root = windows ? join(base, "node_modules") : join(base, "lib", "node_modules");
    const commands = windows ? base : join(base, "bin");
    const folder = join(root, "@opum-ai", "tasks");
    const name = `@opum-ai/tasks-${process.platform}-${process.arch}`;
    const command = join(commands, windows ? "opum-tasks.cmd" : "opum-tasks");
    const file = windows ? "opum-tasks.exe" : "opum-tasks";
    const probe = realProbe({ packageRoot: base });
    const put = (path: string, text = "") => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    };
    // The command has to answer with the installed version.
    const putCommand = () => {
      put(command, windows ? "@echo off\r\necho 1.0.2\r\n" : "#!/bin/sh\necho 1.0.2\n");
      chmodSync(command, 0o755);
    };
    const found = async () => {
      const checked = await runChecks({
        probe: {
          ...probe,
          system: () => ({ platform: windows ? "win32" : "linux", os: "X", arch: "x64", nodeVersion: "24.4.0", glibc: true, sudo: false, linuxIds: [] }),
          version: () => "2.51.0",
          onPath: () => true,
          writable: () => true,
          inProject: () => false,
          coreVersion: () => "1.0.3",
        },
        installer: {
          detect: () => ({ ok: true, manager: "npm" }),
          globalRoot: () => root,
          installedVersion: (_m, pkg) => (existsSync(join(root, pkg, "package.json")) ? "1.0.2" : null),
          versionInfo: () => null,
          detectPresence: () => (existsSync(command) ? { command: "opum-tasks", path: command, legacy: false } : null),
        } as Partial<InstallerDeps> as InstallerDeps,
        agents: { find: async () => ({ kind: "found", agents: [] }), state: async () => null, command: () => "", run: async () => ({ kind: "done" }) },
      });
      return checked.ok ? checked.facts.products[0]?.kind : checked;
    };
    const manifest = join(folder, "package.json");
    const written = JSON.stringify({ version: "1.0.2", bin: { "opum-tasks": "cli.js" }, optionalDependencies: { [name]: "1.0.2" } });
    const program = join(folder, "node_modules", name, "bin", file);
    expect(await found()).toBe("missing");
    putCommand();
    // A command left behind without its package is no other installation.
    expect(await found()).toBe("missing");
    put(manifest, written);
    put(join(folder, "cli.js"));
    expect(await found()).toBe("broken"); // no platform package
    put(join(folder, "node_modules", name, "package.json"), "{}");
    expect(await found()).toBe("broken"); // no program in it
    put(program);
    expect(await found()).toBe("installed");
    rmSync(command);
    expect(await found()).toBe("broken"); // no command file
    putCommand();
    rmSync(manifest);
    expect(await found()).toBe("broken"); // the folder without its manifest
    // Beside the product, where a manager hoists it, is as good.
    rmSync(join(folder, "node_modules"), { recursive: true });
    put(manifest, written);
    put(join(root, name, "package.json"), "{}");
    put(join(root, name, "bin", file));
    expect(await found()).toBe("installed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
