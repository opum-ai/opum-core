# First-publication stub for the @opum-ai/core npm name

## Purpose

Give the first `1.0.0` promotion of `@opum-ai/core` a plain prior `latest` to
record. A package's **first** publish sets `latest` whatever dist-tag is used,
so staging `1.0.0-rc.N` onto a name with no prior release would leave an rc on
`latest`; promotion then refuses it, because a promotion records a plain
`X.Y.Z` prior. Publishing `0.0.0` first leaves `latest` on a plain release, and
the existing promotion path needs no change.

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

## Scope: one name, two confirmations pending

Core's release set is `@opum-ai/core` alone: the launcher and installer are
Node-compatible CJS and the shared library is compiled into each module, so no
platform package is needed (ADR section 2).

Two design confirmations are still open, and either one changes the bytes:

- **D1 (packaging)** — if opum-doc rules Core is Bun-compiled like the modules,
  the set grows to seven names (the launcher plus six platform packages), and
  the six rows are added to the packer's `STUBS` table and to this runbook.
  The packer needs no code change.
- **D4 (notice text)** — the text below, and the deprecation text, is the
  proposal in D4: `not released yet; install @opum-ai/context and
  @opum-ai/tasks`. If opum-doc changes it, rebuild, re-measure, and replace
  the hash and both texts before publishing.

**Do not run this sitting until D1 and D4 are confirmed.** A published name is
permanent; the wrong bytes cannot be withdrawn as a rollback step.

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
| `@opum-ai/core` | `sha512-tgT5yFPUNjzuH60kjlaVNP9/yeYxyIzzdpG8prtgXLySiRSvI/JEgYQbqhOUBR6o14+XriS1hKryGf/0HxnDGg==` | confirmed by DEC-325 option A; notice text pending D4 |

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

The deprecation text is the notice the launcher prints (pending D4):

```
npm deprecate @opum-ai/core@0.0.0 'not released yet; install @opum-ai/context and @opum-ai/tasks' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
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

- It does not change promotion code. `scripts/promote-release.mjs` (OCORE-7)
  records the `0.0.0` prior exactly as DEC-325 says; the 28 December promotion
  is the verification that it succeeds with that prior.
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
