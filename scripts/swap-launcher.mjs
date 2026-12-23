// usage: swap-launcher.mjs <folder with module tarballs> <new start script>: puts the start script into Context's root tarball, nothing else
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const [dir, script] = process.argv.slice(2);
const name = readdirSync(dir).filter((f) => /^opum-ai-context-\d.*\.tgz$/.test(f));
if (name.length !== 1) throw new Error(`expected one root tarball, found ${name}`);
const work = mkdtempSync(join(tmpdir(), "swap-"));
const tar = (args, cwd) => { const r = spawnSync("tar", args, { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr || String(r.error)); };
copyFileSync(join(dir, name[0]), join(work, "in.tgz"));
tar(["-xzf", "in.tgz"], work);
const at = join(work, "package", "bin", "opum-context.cjs");
if (readFileSync(at).equals(readFileSync(script))) throw new Error("the start script is already the same");
copyFileSync(script, at);
tar(["-czf", "out.tgz", "package"], work);
copyFileSync(join(work, "out.tgz"), join(dir, name[0]));
console.log(`SWAPPED ${resolve(script)} into ${name[0]}`);
