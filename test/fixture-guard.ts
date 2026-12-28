/**
 * Fixture guard (bunfig.toml `[test] preload`), binding fleet rule after the ODOC-692 incident: a
 * credential test wrote a 27-byte `exit 0` stub into a fake toolcache THROUGH A SYMLINK to the host
 * node, overwriting the operator's node and bun.
 *
 * 1. Link guard — replaces symlinkSync/symlink, promises.symlink, linkSync/link and promises.link on
 *    the node:fs object before any test file links against it. A link whose target resolves outside
 *    the real tmpdir AND outside the repository root is refused, whether it exists (realpath'd) or
 *    dangles (judged by its resolved text). A fixture that needs a host binary must COPY it
 *    (copyFileSync), never link it.
 * 2. Host-runtime guard — refuses to start if node or bun is under 4 KiB (the stub's signature), and
 *    re-hashes both after EVERY test, naming the path. This is the only backstop for an `ln -s` run by a
 *    spawned shell, which the JS wrapper cannot see.
 *
 * This module must NOT import "node:fs" (or anything that imports it) by name before the wrappers are
 * installed: Bun snapshots a builtin module's named exports at the first named import, and every later
 * named import would keep the ORIGINAL functions. require() hands back the live object, so test files
 * that link afterwards resolve to the wrappers.
 */
import { afterEach } from "bun:test";

const fs = require("node:fs") as Record<string, any>;
const os = require("node:os") as typeof import("node:os");
const path = require("node:path") as typeof import("node:path");
const crypto = require("node:crypto") as typeof import("node:crypto");
const cp = require("node:child_process") as typeof import("node:child_process");

const REAL_TMP = fs.realpathSync(os.tmpdir());

type Resolve = (dir: string) => string;
/** Both spellings of one folder. On Windows fs.realpathSync keeps a short name (RUNNER~1) that
 * fs.realpathSync.native writes out in full. */
export function folderSpellings(dir: string, plain: Resolve = fs.realpathSync, native: Resolve = fs.realpathSync.native): string[] {
  return [plain(dir), native(dir)];
}
const TMP_SPELLINGS = folderSpellings(os.tmpdir());
const REAL_REPO = fs.realpathSync(path.join(__dirname, ".."));

// Fleet finding 8 (loud preload): a marker any test can see WITHOUT importing this module, so a test
// that never imports the guard proves bunfig's preload actually ran.
(globalThis as Record<symbol, unknown>)[Symbol.for("opum-core.fixtureGuard")] = true;

/** True when `p` is the real tmpdir (in either spelling) or the repository root, or lies inside either. */
export function insideFixtureRoots(p: string, tmpSpellings: readonly string[] = TMP_SPELLINGS): boolean {
  return [...tmpSpellings, REAL_REPO].some((root) => p === root || p.startsWith(root + path.sep));
}

/** realpath where the path exists; otherwise its directory's realpath joined to its name, so a dangling
 * link is judged by where it points even when the fixture sits on an unresolved tmpdir (macOS /var). */
const canonical = (p: string): string => {
  try { return fs.realpathSync(p); } catch {
    try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { return p; }
  }
};

/** Throws when a link target, resolved against `base`, leaves the tmpdir and the repository root. */
export function assertLinkTarget(kind: "symlink" | "hard link", target: unknown, base: string): void {
  if (typeof target !== "string") return; // not a path: let fs raise its own TypeError
  // Resolve the link's directory first: on macOS a fixture may sit under /var while the tmpdir's real
  // path is /private/var, and a DANGLING target there must still count as inside.
  const abs = path.isAbsolute(target) ? target : path.resolve(canonical(base), target);
  const real = canonical(abs);
  if (!insideFixtureRoots(real)) {
    throw new Error(
      `fixture guard: refusing to create a ${kind} to ${JSON.stringify(abs)} (through ${JSON.stringify(target)}): it resolves to ${real}, outside ${REAL_TMP} and the repository root ${REAL_REPO}. ` +
        "Copy the target into the fixture instead of linking it (ODOC-692).",
    );
  }
}

/** The host-runtime tripwire: a missing or under-4-KiB runtime is the exit-0 stub, never a real binary. */
export function assertHostRuntime(p: string): void {
  let size: number;
  try { size = fs.statSync(p).size; } catch { throw new Error(`fixture guard: cannot stat host runtime ${p}`); }
  if (size < 4096) throw new Error(`fixture guard: host runtime ${p} is ${size} bytes (under 4 KiB) — refusing to run: it looks like the exit-0 stub, not a real binary`);
}

const sha256 = (p: string) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

// --- the link guard -----------------------------------------------------------------------------
// Symlink targets are resolved against the LINK's directory (what the link will mean); hard-link
// arguments are resolved against the process cwd (what fs itself does with them).
type AnyFn = (...args: unknown[]) => unknown;
const original = {
  symlinkSync: fs.symlinkSync as AnyFn,
  symlink: fs.symlink as AnyFn,
  linkSync: fs.linkSync as AnyFn,
  link: fs.link as AnyFn,
  pSymlink: fs.promises.symlink as AnyFn,
  pLink: fs.promises.link as AnyFn,
};
fs.symlinkSync = function (target: unknown, linkPath: unknown, type?: unknown) {
  assertLinkTarget("symlink", target, path.dirname(String(linkPath)));
  return original.symlinkSync(target, linkPath, type);
};
fs.symlink = function (target: unknown, linkPath: unknown, typeOrCb?: unknown, cb?: unknown) {
  assertLinkTarget("symlink", target, path.dirname(String(linkPath)));
  return original.symlink(target, linkPath, typeOrCb, cb);
};
fs.linkSync = function (existing: unknown, linkPath: unknown) {
  assertLinkTarget("hard link", existing, process.cwd());
  return original.linkSync(existing, linkPath);
};
fs.link = function (existing: unknown, linkPath: unknown, cb?: unknown) {
  assertLinkTarget("hard link", existing, process.cwd());
  return original.link(existing, linkPath, cb);
};
fs.promises.symlink = async function (target: unknown, linkPath: unknown, type?: unknown) {
  assertLinkTarget("symlink", target, path.dirname(String(linkPath)));
  return original.pSymlink(target, linkPath, type);
};
fs.promises.link = async function (existing: unknown, linkPath: unknown) {
  assertLinkTarget("hard link", existing, process.cwd());
  return original.pLink(existing, linkPath);
};
// "node:fs/promises" may be a distinct module object from fs.promises; patch it too, before any test
// file imports it by name (see the snapshot note in the header).
const fsp = require("node:fs/promises") as Record<string, any>;
if (fsp !== fs.promises) {
  const origSymlinkP = fsp.symlink as AnyFn;
  const origLinkP = fsp.link as AnyFn;
  fsp.symlink = async function (target: unknown, linkPath: unknown, type?: unknown) {
    assertLinkTarget("symlink", target, path.dirname(String(linkPath)));
    return origSymlinkP(target, linkPath, type);
  };
  fsp.link = async function (existing: unknown, linkPath: unknown) {
    assertLinkTarget("hard link", existing, process.cwd());
    return origLinkP(existing, linkPath);
  };
}

// --- the host-runtime guard ----------------------------------------------------------------------
// Ask node for its own native execPath: bash's `command -v node` yields a POSIX path on Windows
// (/c/hostedtoolcache/...) that fs cannot stat, and this preload runs on every test file there too.
// Fleet finding 8: on win32 a missing node must not crash the launcher-dispatch leg, which does not
// need it; the notice is logged and the re-hash is scoped to the runtimes that were found.
const WIN32 = process.platform === "win32";
const probe = cp.spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" });
let nodePath = (probe.stdout ?? "").trim();
if (probe.status !== 0 || nodePath === "") nodePath = Bun.which("node") ?? "";
if (nodePath === "") {
  if (WIN32) console.error("fixture guard: node not found on win32 — the host-runtime re-hash covers bun only");
  else throw new Error(`fixture guard: node is not on PATH; the suite needs it to exercise the pinned scripts (${(probe.stderr ?? "").trim()})`);
}
const HOSTS = nodePath === "" ? [process.execPath] : [nodePath, process.execPath];
for (const p of HOSTS) assertHostRuntime(p);
const HASHES = new Map(HOSTS.map((p) => [p, sha256(p)]));
afterEach(() => {
  for (const p of HOSTS) if (sha256(p) !== HASHES.get(p)) throw new Error(`HOST RUNTIME WAS MODIFIED during the run: ${p}`);
});
