// A small registry on this machine for installer-check.yml. It serves the two
// install scripts and, with --core, the packed commit as @opum-ai/core. Every
// other request goes on to the public registry.
//
//   node registry.mjs --repo <dir> [--core <tarball>]
//
// Prints its address. GET /__stall?<part> then holds every request whose path
// contains <part>, without an answer, until GET /__stall.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PUBLIC = "https://registry.npmjs.org";
const NAME = "@opum-ai/core";

export function serve({ repo, core, manifest }) {
  const tarball = core ? readFileSync(core) : null;
  let stalled = "";
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://local");
    const path = decodeURIComponent(url.pathname);
    if (path === "/__stall") {
      stalled = url.search.slice(1);
      return void response.end("ok");
    }
    if (stalled && path.includes(stalled)) return; // never answered
    if (path === "/install.sh" || path === "/install.ps1") {
      const file = join(repo, "install", path.slice(1));
      // A script that isn't there yet (install.ps1 before it lands) is a 404,
      // not an unhandled error.
      if (!existsSync(file)) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return void response.end(`not here: ${path}`);
      }
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      return void response.end(readFileSync(file));
    }
    if (tarball && path === "/__core.tgz") return void response.end(tarball);
    if (tarball && path.startsWith(`/${NAME}`) && !path.includes("/-/")) {
      const published = await (await fetch(`${PUBLIC}/${NAME.replace("/", "%2f")}`)).json();
      const version = {
        ...manifest,
        dist: {
          tarball: `http://127.0.0.1:${server.address().port}/__core.tgz`,
          integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
        },
      };
      published.versions[manifest.version] = version;
      published["dist-tags"].latest = manifest.version;
      // `npm view <name>@<version>` and Bun ask for one version by itself.
      const asked = path.slice(NAME.length + 2);
      response.setHeader("Content-Type", "application/json");
      return void response.end(JSON.stringify(asked === manifest.version ? version : published));
    }
    response.writeHead(302, { Location: `${PUBLIC}${request.url}` }).end();
  });
  return new Promise((ready) => server.listen(0, "127.0.0.1", () => ready(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
  const repo = value("--repo");
  const core = value("--core");
  const server = await serve({ repo, core, manifest: core && JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) });
  console.log(`http://127.0.0.1:${server.address().port}`);
}
