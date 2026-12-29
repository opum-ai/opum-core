---
# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json
type: ADR
title: Core package layout and the shared-library boundary
tags:
  - core
  - package
  - shared-library
  - boundary
summary: "Core ships as @opum-ai/core 1.0.0: a Node launcher, a thin installer and a shared library compiled into each module (DEC-305 item 2)."
status: stable
decisions:
  - DEC-305
generated:
  by: lore/0.15.1
  at: 2026-12-10T22:25:55.067Z
---

# Core package layout and the shared-library boundary

## Status

Accepted. This record is opum-core's implementation of **opum-doc DEC-305 item
(2)** and of section 2 of opum-doc's rebrand ADR,
`docs/adr/adopt-one-opum-brand-with-an-opum-core-launcher-and-plain-named-modules.md`.
The decision itself is opum-doc's; this ADR records how this repository lays the
decision down and what it means for the boundary between Core and its modules.

## Context

Opum Core is the `opum` command, the thin module installer and the shared
library every Opum module builds on. It ships at **1.0.0** with Opum Context and
Opum Tasks (DEC-305 item 6). Two modules consume it: they take a caret range of
`@opum-ai/core` and compile its shared-library source into their own binaries,
which are Bun programs. Core must therefore be stable enough for a caret range
and Node-compatible enough to be installed and launched by any Node on the
runner or the user's machine.

## Decision

### Package

- The package is **`@opum-ai/core`**; the command is **`opum`**; the version line
  is Core's own and starts at 1.0.0 (DEC-305 items 2 and 6).
- It is a **Node-compatible CommonJS** package with **no runtime dependencies**
  and **no platform packages** (DEC-330 D1, option A). Devdependencies (Bun,
  TypeScript) are build-time only.
- The published tree is `bin/`, `dist/` (CommonJS JavaScript and `.d.ts`),
  `LICENSE` and `README.md`. `bin/opum.cjs` is the entry point; it loads
  `dist/cli.js`. The package root exports the shared library, and
  `engines.node` declares Node 22 or newer.

### Launcher

- `opum <name> [args…]` runs `opum-<name>` from `PATH`, passing the arguments,
  the standard streams and the exit code through unchanged. Dispatch is open, so
  `opum control` runs `opum-control`.
- Bare `opum` and `opum list` name the modules Core knows and list any other
  `opum-*` command under a separate heading.

### Installer

- `opum add <module>` installs `@opum-ai/<module>` with the package manager that
  installed Core.
- `opum update` is pair-aware: it moves each installed pair in Core's
  known-module table to the registry's `latest` for that pair, and refuses —
  naming both versions — when the pair's two members differ (DEC-330 D2,
  DEC-330 (a2) Q4). Core and every module outside a pair keep their own version
  lines (rebrand ADR section 6).
- `opum setup` installs the products, their plugins for Claude Code and Codex,
  and the chosen skills. It is run by the bin and not inside `main()`: `main` is a
  public export that answers at once, and setup waits for answers and downloads.
  `main(["setup"])` refuses and returns 2.
- `opum remove` ships after launch.
- `setup`, `add`, `update`, `remove` and `list` are Core's own subcommands; no
  module may take one of those names.

### Shared library

- Code more than one module needs lives in Core's source and is **compiled into
  each module**: the command-contract result envelope, the exit-code taxonomy,
  output-mode resolution, diagnostics and presence detection.
- Core **implements** opum-doc's `docs/specs/opum-command-contract.md` and does
  **not change** it. Its export surface carries an **additive-only** semver
  promise: new fields, kinds, error types, envelope keys (keeping `principal`
  last) and exports are additions; renaming, removing or repurposing a shipped
  export needs a spec amendment.
- Cross-module features switch on by **presence detection**, never by a version
  comparison; the exact Context/Tasks pair lock governs compatibility
  (DEC-305 item 5).
- Core has **no registry, lockfile or package manager of its own**. Modules
  depend on Core; Core does not depend on a module.

## Consequences

- Other repositories read `bin/opum.cjs`, the shared-library export surface at
  build time, the `@opum-ai/core` version recorded for each qualification, and
  `release/first-publication/`. A change to any of them is a cross-repository
  change even when the diff is small.
- Because the library is compiled in, a Core fix reaches a module only when that
  module rebuilds. The additive-only promise is what keeps a caret range safe
  across that rebuild.
- The launcher and installer stay plain Node CommonJS precisely because the
  modules they dispatch are Bun programs; Core must not require Bun to install
  itself or to run a module's command.
