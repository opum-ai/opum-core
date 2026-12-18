---
# yaml-language-server: $schema=../../.lore/schemas/runbook.schema.json
type: Runbook
title: First-publication stub for the @opum-ai/core npm name
summary: How the operator publishes the 0.0.0 reservation stub so @opum-ai/core has a plain prior latest before the first 1.0.0 stage (DEC-325 option A; DEC-331 (a8)).
status: stable
---

# First-publication stub for the @opum-ai/core npm name

## Purpose

Give `@opum-ai/core` a plain prior `latest` before its first `1.0.0` stage.
A package's **first** publish sets `latest` whatever dist-tag is used,
so staging `1.0.0-rc.N` onto a name with no prior release would leave an rc on
`latest`; the release plan refuses an absent prior `latest` for either tag.
Publishing `0.0.0` first leaves `latest` on a plain release, and the stored
`1.0.0` candidate then stages under `tag=latest` (DEC-331 (a8); Core has no
promote route).

This runbook prepares the operator's sitting (DEC-325 option A, accepted
2026-12-09; the a2 relay to team-lead confirms it covers every name in a release
set that has no prior `latest`). It is executed by the operator first-party on
18 December. **Publishing is tier 3**: no agent runs these commands, no agent
logs in to npm, and no credential leaves the operator's own session.

The stub is modelled on opum-tasks OTSK-605 (`opum-ai/opum-tasks#28`).

## Prerequisites

- A clean checkout of `origin/dev` containing this runbook and
  `release/first-publication/stubs/` (OCORE-2).
- The operator's own npm login as a member of the `@opum-ai` scope. Do not hand
  an agent a token; the login is the operator's.
- Node and npm. The hashes below were measured with **node v24.22.2 and npm
  12.2.1**; the pack script checks reproducibility itself.

## Scope: one name, ruled

Core's release set is `@opum-ai/core` alone. DEC-330 rules D1 **A**:
`@opum-ai/core` is a Node-compatible CommonJS package with no platform
packages, because the launcher and installer have no compiled logic and the
shared library is compiled into each module. This stub set is therefore one
name.

DEC-330 rules D4 the notice and deprecation text: `not released yet; install
@opum-ai/lore and @opum-ai/quest`. It names the packages that exist on npm
today; `@opum-ai/context` and `@opum-ai/tasks` are themselves `0.0.0` stubs
until 28 December, the same reason opum-tasks' stub points at
`@opum-ai/quest`.

## Steps

### 1. Pack and verify the tarball

From the repository root, pack into a directory outside the repository (tarballs
are build artefacts and are never committed):

```
node scripts/pack-first-publication-stubs.mjs --out <tarball-dir>
```

The script packs the stub **twice**, refuses if the two tarballs differ, and
compares its own hash against the integrity npm reports. Before packing it
refuses a stub that declares `dependencies`, `optionalDependencies` or any
`scripts` key, and it refuses a tarball whose file list is not exactly
`package.json`, `README.md` and `bin/opum.cjs`, so a lifecycle hook or a stray
file cannot ride the reservation. It prints the tarball path, its `sha512`
integrity and the exact commands below.

The tarball must match the recorded hash before anything is published:

| package | sha512 integrity | state |
| --- | --- | --- |
| `@opum-ai/core` | `sha512-pYMsCbFdkyYOBC16RZTVYp0+PuYQd6fwP/74HiBNGzlr71AZ98du+lLvGneMlUY6G8thLTBxJHsnSnErtBrAQQ==` | confirmed by DEC-325 option A; notice text set by DEC-330 D4 |

A hash that differs from this table means the tarball is not the artefact this
runbook describes: **stop and report, do not publish.**

### 2. Log in

```
npm login
```

This is the operator's own credential step. If the account requires two-factor
authentication, add `--otp <code>` to the publish below.

### 3. Publish

```
npm publish <tarball-dir>/opum-ai-core-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

**After the publish**, before doing anything else, compare the `integrity:` line
npm prints with the hash in the table above. A mismatch means the registry did
not receive the bytes this runbook describes: stop and report.

### 4. Deprecate the reserved version

The deprecation text is the notice the launcher prints (DEC-330 D4):

```
npm deprecate @opum-ai/core@0.0.0 'not released yet; install @opum-ai/lore and @opum-ai/quest' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

### 5. Verify anonymously that the published bytes are the reviewed bytes

The name must read `latest` on `0.0.0`:

```
curl -fsS 'https://registry.npmjs.org/-/package/@opum-ai%2fcore/dist-tags'
```

Expected: `{"latest":"0.0.0"}`.

Then read back the published integrity of the reserved version and compare it
with the recorded hash:

```
npm view @opum-ai/core@0.0.0 dist.integrity --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

The output must equal the `sha512` in the table above. Then confirm the
deprecation text is visible:

```
npm view @opum-ai/core@0.0.0 deprecated
```

Record, on OCORE-2, the `dist-tags` read, the `dist.integrity` match and the
`deprecated` text. Only then is the reservation complete.

## What this does not do

- It does not change the release route. The `0.0.0` prior leaves `latest` on a
  plain release exactly as DEC-325 says; the 28 December stage of the stored
  `1.0.0` candidate with `tag=latest` (DEC-331 (a8)) is the verification that it
  succeeds with that prior.
- It does not publish any product code. The only bytes published are the stub's
  manifest, README and notice bin.
- It does not unpublish anything. A registry name, once reserved, stays
  reserved; withdrawing a reservation is a new decision, not a rollback step.

## Rollback

There is none at this layer, by design. The stub is a cheap and permanent
history entry; the irreversible action is the publish itself, which is why it
sits in the operator's sitting. If the name was reserved with the wrong bytes,
report it rather than unpublishing: npm's unpublish window and the scope's
history make removal a new decision (tier 3), not a runbook step.
