import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import {
  detectModulePresence,
  findExecutable,
  listOpumCommandsOnPath,
  planLaunch,
  resolveComspec,
  resolveLauncherCommand,
} from "../src/launcher/presence.js";

/**
 * OCORE-5: the presence seam, tested off the real environment by injecting the
 * PATH, platform and PATHEXT. Covers the strict launcher lookup, the legacy
 * alias fallback (OCORE-4 AC3), the bare-listing scan, and the Windows PATHEXT
 * rules without needing a Windows host.
 */

function fixtureDir(): string {
  return mkdtempSync(join(tmpdir(), "opum-presence-"));
}

function stub(dir: string, name: string, { exec = true } = {}): string {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, exec ? 0o755 : 0o644);
  return path;
}

test("findExecutable finds an executable on PATH and ignores a non-executable", () => {
  const dir = fixtureDir();
  const exec = stub(dir, "opum-tasks");
  stub(dir, "opum-plain", { exec: false });
  const env = { path: dir, platform: "linux" as const };
  expect(findExecutable("opum-tasks", env)).toBe(exec);
  expect(findExecutable("opum-plain", env)).toBeNull();
  expect(findExecutable("opum-absent", env)).toBeNull();
});

test("resolveLauncherCommand is strict: opum-<name> only, never the legacy exec", () => {
  const dir = fixtureDir();
  const env = { path: dir, platform: "linux" as const };
  stub(dir, "quest");
  // Only the legacy command is present: the launcher must NOT fall back to it.
  expect(resolveLauncherCommand("tasks", env)).toBeNull();

  stub(dir, "opum-tasks");
  expect(resolveLauncherCommand("tasks", env)?.command).toBe("opum-tasks");

  // Open dispatch: an unknown name resolves opum-<name>.
  stub(dir, "opum-control");
  expect(resolveLauncherCommand("control", env)?.command).toBe("opum-control");
});

test("detectModulePresence uses the new command first, legacy second", () => {
  const dir = fixtureDir();
  const env = { path: dir, platform: "linux" as const };
  stub(dir, "quest");
  const legacy = detectModulePresence("tasks", env);
  expect(legacy?.command).toBe("quest");
  expect(legacy?.legacy).toBe(true);

  stub(dir, "opum-tasks");
  const fresh = detectModulePresence("tasks", env);
  expect(fresh?.command).toBe("opum-tasks");
  expect(fresh?.legacy).toBe(false);
});

test("detectModulePresence covers the opum-context -> lore fallback too (OCORE-4 AC4)", () => {
  // The AC names both legacy pairs; this mirrors the tasks/quest test for the
  // context/lore pair so neither half of the fallback is left untested.
  const dir = fixtureDir();
  const env = { path: dir, platform: "linux" as const };
  stub(dir, "lore");
  const legacy = detectModulePresence("context", env);
  expect(legacy?.command).toBe("lore");
  expect(legacy?.legacy).toBe(true);
  expect(legacy?.path).toBe(join(dir, "lore"));

  stub(dir, "opum-context");
  const fresh = detectModulePresence("context", env);
  expect(fresh?.command).toBe("opum-context");
  expect(fresh?.legacy).toBe(false);
});

test("listOpumCommandsOnPath lists only opum-* executables, deduplicated and sorted", () => {
  const dir = fixtureDir();
  stub(dir, "opum-b");
  stub(dir, "opum-a");
  stub(dir, "other-tool");
  stub(dir, "opum-noexec", { exec: false });
  const list = listOpumCommandsOnPath({ path: dir, platform: "linux" });
  expect(list.map((entry) => entry.command)).toEqual(["opum-a", "opum-b"]);
});

test("Windows: PATHEXT is honored when finding and listing opum-* commands", () => {
  const dir = fixtureDir();
  // On Windows existence + a recognised extension is enough; the file need not
  // carry a Unix exec bit.
  writeFileSync(join(dir, "opum-tasks.CMD"), "@echo off\r\n");
  const env = {
    path: dir,
    platform: "win32" as const,
    pathExt: ".COM;.EXE;.BAT;.CMD",
  };
  expect(findExecutable("opum-tasks", env)).toBe(join(dir, "opum-tasks.CMD"));
  expect(detectModulePresence("tasks", env)?.command).toBe("opum-tasks");
  expect(listOpumCommandsOnPath(env).map((entry) => entry.command)).toEqual([
    "opum-tasks",
  ]);
});

test("resolveComspec defaults to an absolute System32 cmd.exe, never a bare one (OCORE-13)", () => {
  expect(resolveComspec({})).toBe("C:\\Windows\\System32\\cmd.exe");
  expect(resolveComspec({ systemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\cmd.exe");
  expect(resolveComspec({ comspec: "D:\\custom\\cmd.exe" })).toBe("D:\\custom\\cmd.exe");
  expect(resolveComspec({})).not.toBe("cmd.exe");
});

test("planLaunch's Windows fallback runs an absolute cmd.exe (OCORE-13)", () => {
  const dir = fixtureDir();
  const shim = join(dir, "opum-raw.cmd");
  // Not a recognisable node shim, so planLaunch takes the escaping fallback.
  writeFileSync(shim, "@ECHO off\r\nnode %~dp0stub.js %*\r\n");
  const plan = planLaunch(shim, ["x"], { platform: "win32", execPath: "node" });
  expect(plan.windowsVerbatimArguments).toBe(true);
  expect(win32.isAbsolute(plan.file)).toBe(true);
  expect(plan.file).toMatch(/\\cmd\.exe$/i);
});
