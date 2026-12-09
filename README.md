# Opum Core

The `opum` command, the thin module installer and the shared library every Opum
module builds on.

Opum Core ships at **1.0.0** on 28 December 2026 with Opum Context and Opum
Tasks (opum-doc DEC-305). The package is `@opum-ai/core`; the command is `opum`.
The design of record is DEC-305 item 2 and the rebrand ADR section 2.

## Install

```sh
npm install -g @opum-ai/core
opum add tasks
```

`opum <name>` runs the installed `opum-<name>` command, passing its arguments,
streams and exit code through unchanged. Bare `opum` lists the modules Core
knows and any other `opum-*` command on `PATH`.

## Development

Requires **Bun 1.3.14** (`.bun-version`) and **Node 22 or newer**. The published
launcher is plain Node CommonJS and needs no Bun; Bun is the development and
test runtime.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck     # tsc over src/ and test/
bun test              # the full suite
bun run build         # tsc -> dist/ (CommonJS + .d.ts)
bun run check         # typecheck, test, build, package-content check
```

`bin/opum.cjs` is the published entry; it loads `dist/cli.js`, so run the build
before invoking it directly:

```sh
node bin/opum.cjs --version
```

Part of the Opum rebrand (opum-ai/opum-doc DEC-305). Code reaches `dev` by pull
request. Tracker prefix `OCORE`.
