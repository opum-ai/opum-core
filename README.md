# Opum Core

The `opum` command, the thin module installer and the shared library every Opum
module builds on.

Opum Core ships at **1.0.0** on 28 December 2026 with Opum Context and Opum
Tasks (opum-doc DEC-305). The package is `@opum-ai/core`; the command is `opum`.
The design of record is DEC-305 item 2 and the rebrand ADR section 2.

## Install

```sh
npm i -g @opum-ai/core
opum add tasks
```

- `opum add <module>` installs `@opum-ai/<module>` with the package manager that
  installed Core. `opum add` and `opum update` work with npm and bun; with pnpm,
  yarn or Volta, install the modules with that tool.
- `opum update` is pair-aware: it moves each installed pair to the registry's
  `latest` for that pair, and refuses, naming both versions, when the pair's two
  members differ (DEC-330 D2, DEC-330 (a2) Q4). Modules outside a pair keep
  their own version lines. (`opum remove` follows after launch.)
- `opum list` names the modules Core knows and lists any other `opum-*` command
  on `PATH` under a separate heading.
- `opum <name>` runs the installed `opum-<name>` command, passing its arguments,
  streams and exit code through unchanged.

The launcher and installer are plain Node CommonJS and need no Bun; the modules
they install and dispatch are Bun programs.

## Library

Modules take a caret range of `@opum-ai/core` and compile the command-contract
surface in (opum-doc DEC-305 item 2). The contract is specified in opum-doc
`docs/specs/opum-command-contract.md`; Core implements it and does not change it.
The seven OCORE-4 open points are resolved by DEC-333, so this is the frozen
1.0.0 surface, exported from the package root:

- **Output modes** (§1) — `OutputMode`, `ModeInputs`, `resolveMode`.
- **The result envelope** (§2) — `ResultEnvelope`, `success`, with a per-kind
  `schemaVersion` override map and an extension mechanism that keeps `principal`
  as the last key and refuses an extension that would shadow a contract key or
  use the reserved `__proto__`.
- **Exit codes** (§3) — `exitCodes`, `ExitCode`, the full table 0–7; the
  type-to-code map is `exitCodeForType`.
- **Diagnostics** (§3, §5) — `DiagnosticErrorType`, `DiagnosticEnvelope`,
  `OpumError`, `toErrorEnvelope`, `UncaughtEnvelope`, `toUncaughtEnvelope`,
  `exitCodeFor`, `envelopeFor`. `exitCodeFor(thrown: unknown): ExitCode` maps any
  thrown value to its code — an `OpumError` by its `type`, anything else to 1 —
  and `envelopeFor(thrown)` is the one dispatch seam a catch block uses: it
  returns `{ envelope, exitCode }` and never throws, so no module re-implements
  the typed-vs-uncaught split. Both envelope projectors never throw, whatever
  value they are handed.
- **Presence detection** (DEC-333 point 7) — `findExecutable`,
  `detectModulePresence`, `PresenceEnv`, `DetectedCommand`: a `PATH` lookup only,
  new command first then the legacy alias, never a version comparison.

**Semver promise: additive-only.** Per the spec's versioning policy, Core only
adds — new fields in `data`, new `kind` values, new `error_type` values, new
top-level envelope keys (keeping `principal` last), and new exports. Renaming,
removing or repurposing a shipped export is a breaking change and needs a spec
amendment, never a silent edit.

**Conformance.** Core's result envelope, exit codes and diagnostics conform to
the spec linked above, including the reserved (still `null`) `principal` field.
Core's conformance test is `test/contract-conformance.test.ts`. It enumerates
two live sources — the `exitCodes` table and the error_type→code map built by
asking the live `exitCodeForType` for each of the seven `DiagnosticErrorType`s —
asserts non-vacuity by exact equality, and proves the check rejects every
deliberate violation the spec names: an empty live or golden enumeration, a
corrupted entry, a missing entry in either direction, an undocumented
exit-code collision, and an out-of-band code above or below 0–7. It accepts the
real data, allowing only the documented `validation`/`drift` pair at code 6 — not
that pair at another code, and not a third type at 6. Per DEC-333 point 5 the
dotted `kind` registry is each module's own obligation; Core keeps the
non-empty-`kind` runtime rule. §1a.7 streaming is per streaming module, not Core
(DEC-333 (a1), option A).

## Development

Requires **Bun 1.3.14** (`.bun-version`) and **Node 22 or newer**. The published
launcher and installer are plain Node CommonJS and need no Bun; the modules they
dispatch are Bun programs, and Bun is Core's development and test runtime.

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
