---
# yaml-language-server: $schema=../../.lore/schemas/runbook.schema.json
type: Runbook
title: Release @opum-ai/core to npm
summary: The staging and promotion route from a green main to a tagged npm release, its gates, and the steps only the operator may take.
status: stable
---

# Release @opum-ai/core to npm

## Purpose

How `@opum-ai/core` goes from a green `main` to a staged, approved, verified and
tagged npm release (DEC-331; release order ruled TAG AT FINALIZE,
`opum-ai/opum-doc#2330`; the credential job ruled option B, DEC-331 (a7),
OCORE-24). It records the order, the gates, what each gate refuses, and the
steps only the operator can take.

**Publication is tier 3 and the operator's alone.** No agent holds the
`NPM_STAGE_TOKEN`, approves a staged version on npmjs.com, logs in to npm, sets
the `npm-release` environment, or dispatches a release. Agents write and review
the workflows; the operator runs them.

## Release set

Core's release set is `@opum-ai/core` alone (DEC-330 D1 A: a Node-compatible
CommonJS package with no platform packages; the shared library is compiled into
each module). This list equals the set recorded on OCORE-7 and OCORE-2, and a
change to it is made in all three places and in
`first-publication-stubs-for-the-opum-core-npm-name.md`.

A release of Core alone, ahead of Tasks and Context, is checked in opum-e2e with
Core declared as a candidate ahead of the published pair. opum-e2e has no
checklist for it on its `dev` branch yet.

| package | first version | release path |
| --- | --- | --- |
| `@opum-ai/core` | `0.0.0` stub (operator, 18 December), then `1.0.0-rc.N`, then `1.0.0` | `release.yml`, then `release-verify.yml` |

## Versions

A release version is `X.Y.Z` or `X.Y.Z-rc.N`, with no leading zeros and N from 1.
`X.Y.Z` is the `version` in `package.json` of the commit that is packed or
released, so raise it there first. `X.Y.Z` goes to `latest`; `X.Y.Z-rc.N` is for
trying out, goes to `release-candidate` and can never qualify. Planning refuses a
version that is already live or is not higher than the one at `latest`, and the
staging step refuses one that is already staged.

## Current state of the route

The route is live. `release.yml` stages a release and publishes nothing live;
`release-verify.yml` verifies the approved release and creates the tag.

The publish job is the **credential job** under option B (DEC-331 (a7),
OCORE-24): it has **no checkout and runs no repository code** — only SHA-pinned
actions, the version-pinned npm and inline pinned bash. Planning, the inputs
re-check, the registry plan and the environment preflight run in the
secret-free `plan` job, which feeds the credential job only validated
`needs.plan.outputs`. The fail-closed first step that once refused every
dispatch was removed by OCORE-24 PR 2, in the same change that added the
route-complete test proving every route leg (G3, finalize, preflight, plan and
the guards) present and red when removed or softened (OCORE-24 AC 9).

The **candidate** mode (OCORE-40, OCORE-43; DEC-317 (a13)) packs and attests a
tarball from a named branch without any registry step. Its qualifying form packs
the **exact release version, `X.Y.Z`**, so its bytes are the bytes that ship; an
`X.Y.Z-rc.N` candidate is for trying out and can never qualify. The candidate run
signs a build-provenance attestation for the bytes it uploads, and its
`candidate-receipt.json` records the ref, SHA, filename, sha512 and attestation
id. **Release-from-candidate** (`mode: release` with `candidate_run_id`) then
stages those stored bytes after checking the receipt, the attestation and that
the candidate's commit is the commit the release run is dispatched at; it does
not re-pack. Pack the candidate from the release commit (DEC-317 (a47)).

The guards, the preflight and the finalize push authentication fail closed, and
only a real runner proves them: the first staging run after launch is that
proof. A refusal there is the guard doing its job; stop and report the run
rather than retrying.

## One-time operator setup (before the first dispatch)

Do these first-party, in this order:

1. **Reserve the name**: publish the `0.0.0` stub (the
   [first-publication runbook](first-publication-stubs-for-the-opum-core-npm-name.md)).
   A first publish sets `latest` whatever tag is used, so without it the first
   rc would sit on `latest`.
2. **Create the `npm-release` environment** with a **custom deployment branch
   policy that admits the branch `main` only**. Add this policy **before** the
   next step.
3. **Add the secret `NPM_STAGE_TOKEN`** to the `npm-release` environment: a
   stage-only npm token, never a publish token. It is not a repository or
   organisation secret.
4. Confirm the repository carries no committed `.npmrc` (CI refuses one).

The plan job's preflight reads the environment's policy before the credential
job starts, and refuses unless `custom_branch_policies` is true and the policy
list is exactly one entry, the branch `main`. An unreadable or wider policy is
a refusal, not a pass.

## Release order

TAG AT FINALIZE: the git tag `v<version>` is created only after the registry
shows an approved release whose attestation binds to the proven commit.

### 1. Stage (`release.yml`)

Dispatch **Release** from `main`, with `version` (`X.Y.Z-rc.N`, or `X.Y.Z` for
promotion) and `tag` (`release-candidate` for an rc, `latest` for the stable
version):

```
gh workflow run release.yml --ref main -f version=X.Y.Z-rc.N -f tag=release-candidate
```

The jobs run in order:

| job | what it does | refuses |
| --- | --- | --- |
| gate | proves which `ci.yml` run built the dispatched commit and fixes the proven SHA (G1) | a dispatch not from `main`, a malformed version, no green CI run for this exact commit |
| package | builds at the proven SHA, runs the source gates, removes `"private": true` and sets the version in its own checkout, packs once, records the sha512 and uploads the tarball with its artifact id | a failed gate (typecheck, test, build, packed-bytes smoke) |
| plan | holds no secret: checks out the proven SHA and proves it is the dispatched SHA that provenance will sign, re-verifies the tarball against the producer's artifact id and sha512, plans against the registry, runs the `npm-release` environment preflight, and outputs the validated version, tag and sha512 | a tarball that is not the package job's bytes or holds a member outside `package/`, a version already live or not higher than `latest`, an absent prior `latest`, a missing or wider environment policy |
| publish | the credential job: no checkout, no repository code. Re-checks the values it received inline, verifies the pinned node binary and the pinned npm tarball, verifies the downloaded tarball against the producer's digest, runs the guards, then `npm stage publish` with provenance | a malformed or mismatched input, node or npm bytes that are not the pinned build, a `BASH_ENV`, `ENV`, `NODE_OPTIONS` or `LD_*` variable, a committed `.npmrc`, npm config other than setup-node's, an empty or placeholder `NPM_STAGE_TOKEN`, an already-staged unapproved version |
| next-step | prints the exact post-approval dispatch; holds no credential | nothing |

Staging publishes **nothing live**. The run ends with the version staged and the
exact next command in the job summary.

To stage a **stored candidate** instead of packing, pass the candidate run's id
with `tag=latest` (DEC-331 (a8): a stored qualifying candidate is staged with
`tag=latest`; the npm stage and the operator's 2FA are the gate, and Core needs
no promote route):

```
gh workflow run release.yml --ref main \
  -f version=X.Y.Z -f tag=latest -f candidate_run_id=<candidate run id>
```

The package job then downloads that run's `candidate-tarballs` and
`candidate-receipt`, and refuses unless all of these hold before anything is
staged:

- the receipt names this repository, this workflow file, that run id, a named
  branch ref, and exactly one `@opum-ai/core` tarball at version `X.Y.Z`;
- the stored tarball's recomputed sha512 equals the receipt's integrity, and the
  candidate directory holds that tarball alone;
- `X.Y.Z` is the `version` in `package.json` of that commit;
- the candidate's commit is the release run's own commit, and that commit is on
  `main`;
- `gh attestation verify` accepts the stored tarball's signed attestation, signed
  by this repository's `release.yml` at that commit and ref.

It stages the stored bytes and re-uploads them as the package job's own
artifact, so plan and publish run unchanged. An rc receipt is refused: only the
qualifying `X.Y.Z` candidate can be staged from storage.

### 1a. Pack and attest a candidate (`release.yml`, `mode: candidate`)

Dispatch **Release** from the branch (a named branch ref, never a tag) with
`mode: candidate`, the exact release version `X.Y.Z` (or `X.Y.Z-rc.N` for
trying out, which can never qualify), and optionally a label:

```
gh workflow run release.yml --ref <branch> \
  -f mode=candidate -f version=X.Y.Z -f candidate_n=<label>
```

The candidate job builds, packs with the same pinned `npm@12.2.3` the release
job uses, signs a build-provenance attestation for the packed bytes, and writes
`candidate-receipt.json`. It uploads `candidate-tarballs` (the tarball alone) and
`candidate-receipt`, both retained 45 days. It holds no secret, no environment,
no registry write and no opportunity to stage or publish: the release-only jobs
are gated on `mode == release`. The label is recorded in the run summary only;
the run id and the integrity set identify the candidate.

### 2. Approve the staged version (operator, tier 3)

On npmjs.com, with two-factor authentication, review the staged
`@opum-ai/core@<version>` and approve it. Reject it instead if anything differs
from what the run reported (version, provenance, the tarball's sha512 in the
package job's summary).

### 3. Verify and tag (`release-verify.yml`)

Dispatch **Release verify** from `main`, with the staging run's id and the
version, exactly as the staging run printed it:

```
gh workflow run release-verify.yml --ref main -f run_id=<staging run id> -f version=<version> \
  -f candidate_run_id=<candidate run id, when release.yml printed one>
```

| job | what it does | refuses |
| --- | --- | --- |
| verify | holds no credential, environment or id-token. Reads the staging run's record (it, not an input, names the published bytes' run) and its jobs (the publish job must have succeeded), then G3: binds the served attestation to `opum-ai/opum-core` at that run's SHA. The candidate is DECLARED by `candidate_run_id`, and the declaration is cross-checked against the staging run's own jobs payload: the package job's stored-candidate step must have concluded success when one is declared and skipped when it is not. When one is declared, verify also binds that receipt's sha512 to the registry's served integrity and outputs the candidate's own commit S as `tag_sha` | a release that is absent or not yet approved (no attestation is served), an attestation for another repository or commit, a run that was not this workflow's `release.yml` staging run, a staging run whose publish job did not run, a declaration that disagrees with the staging run's record, or a declared candidate whose receipt is missing or expired (it refuses; it never tags the staging run's commit in its place) |
| finalize | the only job with `contents: write`; needs `verify`; creates `v<version>` at `tag_sha` — the candidate's own commit S for release-from-candidate, else the staging run's SHA M — and asserts the **remote** tag peels to it | a malformed SHA or version, a tag that already exists at another commit (the push is rejected, nothing moves), a remote tag that does not peel to the bound commit |

An unapproved release failing here is correct: approve it first (step 2), then
dispatch again. Dispatching again is safe: a tag already at the proven SHA is
accepted.

### 4. Read back (operator)

```
npm view @opum-ai/core dist-tags --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
git ls-remote https://github.com/opum-ai/opum-core refs/tags/v<version>
```

The version is on its intended dist-tag, and the tag resolves to the `tag_sha`
the verify run printed: the staging run's SHA (for release-from-candidate this
is also the candidate's commit). Record both on OCORE-7.

### 5. Promote

When an rc is accepted, repeat steps 1 to 4 with `version=X.Y.Z` and
`tag=latest`. Promotion refuses a prerelease and an absent prior `latest`.

## If a step refuses

| symptom | meaning | action |
| --- | --- | --- |
| gate: no green CI run | CI has not passed on this exact commit | wait for or fix CI; never dispatch from another ref |
| plan: preflight refuses | the environment is missing, unreadable, or its policy is not main-only | the operator fixes the environment (setup step 2); agents do not |
| publish: "the staged list is unreadable or already holds this version" | the version is already staged and unapproved, or the stage list cannot be read with the token in effect | if it is staged, approve or reject it on npmjs.com, because staging again is not a resume. Otherwise check that `NPM_STAGE_TOKEN` is the stage-only token for `@opum-ai/core`, then stop and report |
| plan: "not the package job's bytes" | the downloaded tarball is not the producer's artifact | stop; report the run; do not repack by hand |
| package: "release-out must hold exactly" the release tarball | the staged directory holds an extra or a missing file | stop; report the run. The artifact holds the tarball alone |
| package: "S != M: the candidate was packed at" | the candidate's commit is not the commit the release run is at | stop; pack a new candidate from the release commit. Do not rewrite history to force it |
| package: "M, the staging head, … is not reachable from origin/main" | the dispatched main commit is no longer on a fresh read of main | stop; the release must be dispatched from main's current head |
| package: "the attestation's certificate does not name the candidate run" | the stored bytes' attestation was not signed by the declared candidate run and attempt | stop; report the run; do not repack by hand |
| package: "is not the receipt's integrity" or "attestation verify" refuses | the stored bytes are not the candidate's, or their attestation is not this repository's `release.yml` at that commit | stop; report the run; do not repack by hand |
| verify: the tag's commit is an rc candidate | an rc receipt can never qualify | use the `X.Y.Z` candidate |
| publish: guard refuses | the runner carried a code-running variable or foreign npm config | stop; report the run, do not retry blindly |
| verify: no attestation | the version is not approved and live | approve it (step 2), then dispatch again |
| finalize: peel refused | the remote tag is not at the proven SHA | stop; report. Do not move or delete the tag by hand without a decision |

## What this does not do

- It does not publish from a developer machine, a tag push or a `dev` push.
- It does not change the dist-tags by hand; promotion goes through the same route.
- It does not make a release without the operator's approval on npmjs.com.
- Candidate mode does not stage, publish or write the registry: it packs and
  attests, and the attestation names the candidate's own commit.
- It does not replace the
  [first-publication runbook](first-publication-stubs-for-the-opum-core-npm-name.md),
  which reserves the name once.
