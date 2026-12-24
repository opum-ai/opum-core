# Opum Core

The `opum` command, the thin module installer and the shared library every Opum
module builds on.

The package is `@opum-ai/core`; the command is `opum`. The modules are
[Opum Tasks](https://github.com/opum-ai/opum-tasks), a task tracker in your
repository, [Opum Context](https://github.com/opum-ai/opum-context), your docs as
context for coding agents, and
[Opum Tracker](https://github.com/opum-ai/opum-tracker), a local page that shows
the tasks of one repository.

## Install

```sh
npm i -g @opum-ai/core
opum add tasks
opum add context
```

- `opum add <module>` installs `@opum-ai/<module>` with the package manager that
  installed Core. `opum add`, `opum update` and `opum list` work with npm and bun;
  with pnpm, yarn or Volta, install the modules with that tool.
- `opum update` is pair-aware: it moves each installed pair to the registry's
  `latest` for that pair, and refuses, naming both versions, when the pair's two
  members differ. Opum Context and Opum Tasks are a pair; Opum Tracker has its
  own version line.
- `opum list` names the modules Core knows and lists any other `opum-*` command
  on `PATH` under a separate heading.
- `opum <name>` runs the installed `opum-<name>` command, passing its arguments,
  streams and exit code through. On Windows it refuses an argument that it cannot
  pass on safely to a command file, and says so.

`opum` needs Node 22 or newer. Opum Tasks and Opum Context need no other
runtime; Opum Tracker also needs [Bun](https://bun.sh) 1.3.14 or newer.

## Library

The package root exports what every Opum module shares, so that all of them
answer in the same form:

- **Output modes** — `OutputMode`, `ModeInputs`, `resolveMode`.
- **The result envelope** — `ResultEnvelope`, `success`, with a per-kind
  `schemaVersion` override map and an extension mechanism that keeps `principal`
  as the last key and refuses an extension that would shadow a contract key or
  use the reserved `__proto__`.
- **Exit codes** — `exitCodes`, `ExitCode`, the full table 0–7; the
  type-to-code map is `exitCodeForType`.
- **Diagnostics** — `DiagnosticErrorType`, `DiagnosticEnvelope`,
  `OpumError`, `toErrorEnvelope`, `UncaughtEnvelope`, `toUncaughtEnvelope`,
  `exitCodeFor`, `envelopeFor`. `exitCodeFor(thrown: unknown): ExitCode` maps any
  thrown value to its code — an `OpumError` by its `type`, anything else to 1 —
  and `envelopeFor(thrown)` is the one dispatch seam a catch block uses: it
  returns `{ envelope, exitCode }` and never throws, so no module re-implements
  the typed-vs-uncaught split. `toUncaughtEnvelope` never throws either, whatever
  value it is handed.
- **Presence detection** — `findExecutable`,
  `detectModulePresence`, `PresenceEnv`, `DetectedCommand`: a `PATH` lookup only,
  new command first then the legacy alias, never a version comparison.

**Semver promise: additive-only.** Within 1.x, Core only adds:
new fields in `data`, new `kind` values, new `error_type` values, new top-level
envelope keys (keeping `principal` last), and new exports. Renaming, removing or
repurposing a shipped export is a breaking change.

## Development

To work on Core itself you need **Bun 1.3.14** (`.bun-version`) and **Node 22 or
newer**. The published `opum` command runs on Node alone.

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

Changes go to the `dev` branch by pull request.

## License

[MIT](LICENSE)
