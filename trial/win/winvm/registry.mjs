// Serves install.ps1 and ONE packed @opum-ai/core from <folder>; every other package is redirected to npm.
// Usage: node registry.mjs <folder with install.ps1 and core.tgz> <port>. Listens on 127.0.0.1 only.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const [folder, port] = process.argv.slice(2);
const tgz = readFileSync(join(folder, "core.tgz"));
const script = readFileSync(join(folder, "install.ps1"));
// Relative name, so that a drive letter is never read as a remote host by tar.
const manifest = JSON.parse(execFileSync("tar", ["-xOf", "core.tgz", "package/package.json"], { cwd: resolve(folder) }).toString());
delete manifest.private;
const self = `http://127.0.0.1:${port}`;
const version = manifest.version;
const packument = JSON.stringify({
  name: "@opum-ai/core",
  "dist-tags": { latest: version },
  versions: {
    [version]: {
      ...manifest,
      dist: {
        tarball: `${self}/core.tgz`,
        integrity: "sha512-" + createHash("sha512").update(tgz).digest("base64"),
        shasum: createHash("sha1").update(tgz).digest("hex"),
      },
    },
  },
});
createServer((req, res) => {
  const path = decodeURIComponent(req.url.split("?")[0]);
  const send = (type, body) => { res.writeHead(200, { "content-type": type }); res.end(body); };
  if (path === "/install.ps1") return send("text/plain; charset=utf-8", script);
  if (path === "/core.tgz") return send("application/octet-stream", tgz);
  if (path === "/@opum-ai/core") return send("application/json", packument);
  res.writeHead(302, { location: "https://registry.npmjs.org" + req.url });
  res.end();
}).listen(Number(port), "127.0.0.1", () => console.log(`serving @opum-ai/core ${version} on ${self}`));
