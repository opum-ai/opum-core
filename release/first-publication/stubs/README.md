# First-publication reservation stubs

`0.0.0` packages that reserve Opum Core's npm names before the first `1.0.0`
release candidate is staged (OCORE-2, DEC-325 option A). A package's first
publish sets `latest` whatever dist-tag is used, so without a prior release the
first rc could sit on `latest`; the release plan refuses an absent prior
`latest` for either tag. Core has no promote route: its stored `1.0.0` candidate
stages under `tag=latest` (DEC-331 (a8)).

| directory | package name |
| --- | --- |
| `core/` | `@opum-ai/core` (launcher; bin prints the reservation notice and exits 1) |

Core's release set is the launcher alone. D1 is ruled A (DEC-330):
`@opum-ai/core` is a Node-compatible CommonJS package with no platform
packages, because the launcher and installer have no compiled logic and the
shared library is compiled into each module. If the set ever grows, the
platform rows are added to the packer's `STUBS` table and to this table; the
packer needs no code change.

Tarballs are build artefacts and are not committed. Pack them, verify their
hashes and print the exact operator commands with:

```
node scripts/pack-first-publication-stubs.mjs
```

The procedure the operator follows on 18 December is
[docs/runbooks/first-publication-stubs-for-the-opum-core-npm-name.md](../../../docs/runbooks/first-publication-stubs-for-the-opum-core-npm-name.md).
