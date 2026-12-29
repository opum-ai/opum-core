// Measurement only. A copy of the npm registry on 127.0.0.1 that can stop one download part way.
// node registry.mjs <port> <folder>. <folder>/hold.txt: "<regex on the tarball's file name> <fraction 0..1>".
// When a tarball is held, <folder>/held-<file> is written.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [port, folder] = process.argv.slice(2);
const self = `http://127.0.0.1:${port}`;
const npmjs = "https://registry.npmjs.org";
const cache = new Map();
const rule = () => {
  try {
    const [pattern, fraction] = readFileSync(join(folder, "hold.txt"), "utf8").trim().split(/\s+/);
    return pattern ? { pattern: new RegExp(pattern), fraction: Number(fraction) } : null;
  } catch {
    return null;
  }
};

createServer(async (req, res) => {
  try {
    if (req.url.endsWith(".tgz")) {
      const file = req.url.slice(req.url.lastIndexOf("/") + 1);
      let body = cache.get(req.url);
      if (!body) {
        const got = await fetch(npmjs + req.url);
        if (!got.ok) { res.writeHead(got.status); res.end(); return; }
        cache.set(req.url, (body = Buffer.from(await got.arrayBuffer())));
      }
      const hold = rule();
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
      if (hold?.pattern.test(file)) {
        const part = Math.floor(body.length * hold.fraction);
        res.flushHeaders();
        if (part > 0) res.write(body.subarray(0, part));
        writeFileSync(join(folder, `held-${file}`), `${part} of ${body.length}\n`);
        console.log(`HELD ${file} at ${part} of ${body.length}`);
        return;
      }
      console.log(`SENT ${file} ${body.length}`);
      res.end(body);
      return;
    }
    const got = await fetch(npmjs + req.url, { headers: { accept: req.headers.accept ?? "application/json" } });
    const text = (await got.text()).replaceAll(`${npmjs}/`, `${self}/`);
    res.writeHead(got.status, { "content-type": got.headers.get("content-type") ?? "application/json" });
    res.end(text);
  } catch (error) {
    console.log(`ERROR ${req.url} ${error.message}`);
    res.writeHead(502);
    res.end();
  }
}).listen(Number(port), "127.0.0.1", () => console.log(`registry on ${self}`));
