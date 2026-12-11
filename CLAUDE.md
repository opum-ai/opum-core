<!-- quest:agent-instructions:begin -->
# Quest agent instructions

This project uses Quest CLI 0.15.1 for tracker operations. Run `quest manifest --json` to discover the supported command contract.

Read the matching guide before tracker work: `quest instructions overview` for the command set and machine contract, `quest instructions task-creation` before creating or splitting tasks, `quest instructions task-execution` before claiming, planning, or recording progress, `quest instructions task-finalization` before checking acceptance criteria or closing a task, and `quest instructions workspace` for initialization, managed instructions, and Backlog.md migration. `quest instructions --list` lists every guide. Search for an existing record with `quest search "<query>" --json` before creating one, and run `quest help <command>` for a command's options and examples.

Quest writes require an explicit actor declaration: `--actor <id> --actor-kind human` for a person, or `--actor <id> --actor-kind delegated-agent --accountable-human <id>` for an agent acting on a person's behalf. Do not edit Quest-authored records directly. CI should run `quest agents --check --require-installed --target claude`: current instructions, and a version-only difference (only the pinned Quest CLI version number is stale) both exit 0; missing, drifted, or malformed managed instructions exit 6. Quest does not retry write conflicts automatically; callers should read the latest task state and perform their own bounded retry when a command returns conflict/exit 5.
<!-- quest:agent-instructions:end -->

# Opum Core

The `opum` launcher, the thin installer and the shared library every Opum module
builds on. The design of record is opum-doc's DEC-305 item (2) and
`docs/adr/adopt-one-opum-brand-with-an-opum-core-launcher-and-plain-named-modules.md`
section 2; this repository is the sole mutation owner of its implementation.

@~/.claude/opum-fleet-operating.md

<!-- opum:repo-profile:begin -->
## opum-core — repository profile

Facts true of this repository only. The operating model above is byte-identical
fleet-wide; this block is where repositories legitimately differ. Keep these
headings, in this order, and write "None known." rather than deleting one that
has no entries yet.

### Role

Opum Core: package `@opum-ai/core`, command `opum`. Ships at 1.0.0 on
28 December 2026 with Opum Context and Opum Tasks (DEC-305 (6)). The launcher
runs `opum-<name>`; the installer is `opum add` plus a pair-aware
`opum update`; the shared library implements the command contract and is
compiled into modules (DEC-305 (2), ADR section 2). Tracker prefix `OCORE`
(DEC-317 Q1).

### Retirement machinery carried here

None known. The repository is one seed commit (e7ce558) with no code; re-check
when the scaffold lands.

### What other repositories read from here

- `bin/opum.cjs`, the `opum` command every Opum module's docs invoke.
- The shared-library export surface, read at build time by opum-context and
  opum-tasks.
- The `@opum-ai/core` version, recorded by opum-e2e for each qualification
  (ADR section 6).
- `release/first-publication/` and its runbook, read by the operator at the
  18 December sitting (DEC-325 option A).

### Constraints and couplings to respect

- Package `@opum-ai/core` and command `opum` are not duplicated anywhere; no two
  packages declare the same command (DEC-305 (3)).
- Modules depend on a caret range of Core's version; Core has no registry,
  lockfile or package manager of its own (ADR section 2).
- `add`, `update`, `remove` and `list` are Core's subcommands; no module may take
  those names (ADR section 2).
- Cross-module features switch on by presence detection, never by version
  comparison; the exact Context/Tasks pair lock governs compatibility (DEC-305
  (5), ADR section 5).
- `opum remove` ships after launch, not in 1.0.0 (ADR section 2).
- Registry publication, including the 18 December 0.0.0 reservation, is tier 3
  and the operator's alone (DEC-325 option A).
- The `dev` and `main` rulesets each carry six required status checks as read
  on 2026-12-11. `dev` requires source gates, node smoke (ubuntu, macos,
  windows), package content, Tracker integrity and caret-range consumer import;
  `main` requires the same without caret-range. Do not say "no checks
  configured" for a `dev` PR.
- Every PR touching package dependencies, lockfiles, CI workflows, install or
  build hooks, or a release or publish path needs an Opus security review before
  merge (DEC-327; DEC-182 (2)).
<!-- opum:repo-profile:end -->
