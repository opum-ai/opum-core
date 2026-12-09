# First-publication reservation stubs

`0.0.0` packages that reserve Opum Core's npm names before the first `1.0.0`
release candidate is staged (OCORE-2, DEC-325 option A). A package's first
publish sets `latest` whatever dist-tag is used, so without a prior release the
promotion tool refuses the rc as a prerelease prior, or leaves the rc on
`latest` for a held launch.

| directory | package name |
| --- | --- |
| `core/` | `@opum-ai/core` (launcher; bin prints the reservation notice and exits 1) |

Core's release set is the launcher alone: the launcher and installer are
Node-compatible CJS and the shared library is compiled into each module, so no
platform package is needed. If opum-doc rules otherwise (D1), the platform rows
are added to the packer's `STUBS` table and to this table; the packer needs no
code change.

Tarballs are build artefacts and are not committed. Pack them, verify their
hashes and print the exact operator commands with:

```
node scripts/pack-first-publication-stubs.mjs
```

The procedure the operator follows on 18 December is
[docs/runbooks/first-publication-stubs-for-the-opum-core-npm-name.md](../../../docs/runbooks/first-publication-stubs-for-the-opum-core-npm-name.md).
