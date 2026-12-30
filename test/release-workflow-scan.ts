import { readFileSync } from "node:fs";
import { join } from "node:path";

import { verifyWorkflowProblems } from "./release-verify-scan";
import { PUBLISH_JOB_NAME } from "../scripts/prove-staging-run.mjs";
import { CANDIDATE_STAGE_STEP_NAME } from "../scripts/check-candidate-declaration.mjs";
import { PUBLISH_USES, canon, yamlKeyProblems } from "./workflow-scan-common";
export { PUBLISH_USES, yamlKeyProblems } from "./workflow-scan-common";

// The structural scanner over .github/workflows/release.yml (OCORE-17, OCORE-18).
// It parses the YAML and scans the PARSED document, so YAML comments drop out
// but a `#` line inside a block scalar is still scanned. Every rule here is
// mutated red in test/ocore17-release-gate.test.ts or test/ocore18-publish-job.test.ts.

export const PROVEN_EXPR = "${{ needs.gate.outputs.proven_sha }}";
const STAGE_SECRET = "${{ secrets.NPM_STAGE_TOKEN }}";
const PUBLISH = "publish";

/**
 * OCORE-24 (DEC-331 a7, option B): the credential job has NO checkout and runs NO repository code.
 * Every run text below is pinned byte for byte, so each can only be removed, never softened.
 *
 * GUARD_RUN opens every run step that touches npm and stands alone as a secretless step directly
 * before the token step (bash sources BASH_ENV before line 1, so only a step holding no token can
 * refuse it safely). It refuses BASH_ENV, ENV and NODE_OPTIONS, a .npmrc, an npm or node outside the
 * runner toolcache, proves `$npm` is the toolcache npm's own bin/npm-cli.js, re-proves the node pin and
 * the installed npm tree (TOOLCHAIN_PROOF) BEFORE any `$npm` call, then defines `clean`: the `env -i`
 * prefix that is the exact allowlist every npm call runs under, and re-checks the userconfig and
 * globalconfig. INSTALL_RUN uses the same guard without the tree proof (the pin is not installed yet)
 * and runs the proof itself right after the install.
 */
export const NODE_SHA256 = "cuIdSZfN8dG0BGoC0thVal765tHXNNB3Z0vGseg6EX4=";
/** npm 12.2.3's dist.integrity, the same bytes the registry serves. */
export const NPM_INTEGRITY = "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
/** The nine bin links arborist reify creates for npm 12.2.3's bundled bins; measured with npm 10.9.8 and 10.9.9. */
export const NPM_BIN_LINKS = "arborist cssesc installed-package-contents node-gyp node-which nopt pacote qrcode-terminal semver";
/**
 * OCORE-24 B2, BN1/BN2/NB1/NB3: before ANY `$npm` call in a guarded step, re-prove the node binary
 * (sha256 == the pin) AND that the installed npm tree is exactly the verified 12.2.3 tarball's contents
 * PLUS npm's own bin links and nothing else. `npm install -g` adds exactly `node_modules/.bin` (arborist
 * reify links the bundled bins regardless of --ignore-scripts; measured with npm 10.9.8 and 10.9.9), so
 * the diff must exit 1 with that one line, the names must be exactly the nine, every entry a symlink
 * resolving inside the tree, and the tarball itself must hold no `.bin`. `--no-dereference` (NB3) keeps
 * the comparison from following links. This block lives inside GUARD_RUN, so it precedes every `$npm`
 * in the NODETAR, GUARD, TOKEN and STAGE steps; INSTALL_RUN carries its own copy after the install.
 */
export const TOOLCHAIN_PROOF =
  "got=\"$(/usr/bin/openssl dgst -sha256 -binary \"$node\" | /usr/bin/openssl base64 -A)\"\n" +
  "[ \"$got\" = \"" + NODE_SHA256 + "\" ] || { echo \"::error::the toolcache Node 22.24.0 binary is not the pinned linux-x64 build (sha256 mismatch); refusing. Nothing was staged.\"; exit 1; }\n" +
  "proof=\"$(/usr/bin/mktemp -d)\"\n" +
  "/bin/cp \"$RUNNER_TEMP/npm-12.2.3.tgz\" \"$proof/npm.tgz\" || { echo \"::error::could not copy the verified npm tarball into a private proof directory; refusing. Nothing was staged.\"; exit 1; }\n" +
  "npsha=\"sha512-$(/usr/bin/openssl dgst -sha512 -binary \"$proof/npm.tgz\" | /usr/bin/openssl base64 -A)\"\n" +
  "[ \"$npsha\" = \"" + NPM_INTEGRITY + "\" ] || { echo \"::error::the npm tarball the proof reads is not the pinned bytes (sha512 mismatch); refusing. Nothing was staged.\"; exit 1; }\n" +
  "tarbins=\"$(/usr/bin/tar -tzf \"$proof/npm.tgz\")\" || { echo \"::error::could not list the verified npm tarball; refusing. Nothing was staged.\"; exit 1; }\n" +
  "tarbin=\"$(printf '%s\\n' \"$tarbins\" | /usr/bin/grep -E '(^|/)\\.bin(/|$)' || true)\"\n" +
  "[ -z \"$tarbin\" ] || { echo \"::error::the verified npm tarball unexpectedly contains a .bin entry; refusing. Nothing was staged.\"; exit 1; }\n" +
  "/usr/bin/tar -xzf \"$proof/npm.tgz\" -C \"$proof\" || { echo \"::error::could not extract the verified tarball; refusing. Nothing was staged.\"; exit 1; }\n" +
  "rc=0\n" +
  "out=\"$(/usr/bin/diff -r --no-dereference \"$proof/package\" \"$npmroot\")\" || rc=$?\n" +
  "[ \"$rc\" = 1 ] || { echo \"::error::the installed toolchain tree is not exactly the verified tarball's contents plus npm's bin links (diff exit $rc); refusing. Nothing was staged.\"; exit 1; }\n" +
  "[ \"$out\" = \"Only in $npmroot/node_modules: .bin\" ] || { echo \"::error::the installed toolchain tree differs from the verified 12.2.3 tarball's contents beyond npm's bin links; refusing. Nothing was staged.\"; exit 1; }\n" +
  "badbin=\"$(/usr/bin/find \"$npmroot/node_modules/.bin\" -mindepth 1 ! -type l)\" || { echo \"::error::could not inspect npm's bin directory; refusing. Nothing was staged.\"; exit 1; }\n" +
  "[ -z \"$badbin\" ] || { echo \"::error::npm's bin directory holds an entry that is not a symlink; refusing. Nothing was staged.\"; exit 1; }\n" +
  "binlinks=\"$(/usr/bin/find \"$npmroot/node_modules/.bin\" -mindepth 1 -maxdepth 1 -exec /usr/bin/basename {} \\; | /usr/bin/sort | /usr/bin/tr '\\n' ' ')\" || { echo \"::error::could not list npm's bin links; refusing. Nothing was staged.\"; exit 1; }\n" +
  "[ \"$binlinks\" = \"" + NPM_BIN_LINKS + " \" ] || { echo \"::error::npm's bin links are not exactly the expected nine; refusing. Nothing was staged.\"; exit 1; }\n" +
  "for link in \"$npmroot\"/node_modules/.bin/*; do case \"$(/usr/bin/readlink -f \"$link\")\" in \"$npmroot\"/node_modules/*) ;; *) echo \"::error::an npm bin link escapes the installed npm tree; refusing. Nothing was staged.\"; exit 1 ;; esac; done\n" +
  "rm -rf \"$proof\"\n";
/**
 * The guard every npm-touching step opens with. BN2: the toolchain proof runs here, right after the
 * npm/node identity checks and BEFORE `clean=` and the four `$npm` calls that follow it, so no npm
 * process runs against an unproven tree in the NODETAR, GUARD, TOKEN or STAGE steps. NB1: `$npm` must
 * resolve to `$npmroot/bin/npm-cli.js`, so the toolchain proven is the one that runs. `$npmroot` is derived
 * through `readlink -f`: the proof's last check compares `readlink -f` output against `$npmroot` textually, so a
 * `$bin/../lib/...` spelling could never match. The pre-install form (GUARD_PRE_RUN, below) is the same guard
 * without the proof, for INSTALL_RUN before the pinned npm is installed; INSTALL_RUN then runs the proof itself.
 */
export const GUARD_PRE_RUN = "for name in BASH_ENV ENV NODE_OPTIONS LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT; do\n  if [ -n \"${!name+x}\" ]; then\n    echo \"::error::$name is set in the credential job; refusing. Nothing was staged.\"\n    exit 1\n  fi\ndone\nif [ -e .npmrc ] || [ -L .npmrc ]; then\n  echo \"::error::a .npmrc exists in the working directory; refusing. Nothing was staged.\"\n  exit 1\nfi\ntest ! -e .npmrc\nnpm=\"$(command -v npm)\"\nnode=\"$(command -v node)\"\nfor tool in \"$npm\" \"$node\"; do\n  case \"$tool\" in\n    \"$RUNNER_TOOL_CACHE\"/node/*) ;;\n    *) echo \"::error::npm or node does not resolve into the runner toolcache's node; refusing. Nothing was staged.\"; exit 1 ;;\n  esac\ndone\nbin=\"${npm%/*}\"\n[ \"${node%/*}\" = \"$bin\" ] || { echo \"::error::npm and node are not in one toolcache bin directory; refusing. Nothing was staged.\"; exit 1; }\nnpmroot=\"$(/usr/bin/readlink -f \"$bin/../lib/node_modules/npm\")\"\n[ \"$(/usr/bin/readlink -f \"$npm\")\" = \"$(/usr/bin/readlink -f \"$npmroot/bin/npm-cli.js\")\" ] || { echo \"::error::$npm is not the toolcache npm's own bin/npm-cli.js; refusing. Nothing was staged.\"; exit 1; }\nclean=(/usr/bin/env -i \"PATH=$bin:/usr/bin:/bin\" \"HOME=$HOME\" \"NPM_CONFIG_USERCONFIG=$RUNNER_TEMP/.npmrc\")\n[ \"$(\"${clean[@]}\" \"$npm\" prefix)\" = \"$PWD\" ] || { echo \"::error::the npm project root is not the empty workspace; refusing. Nothing was staged.\"; exit 1; }\n[ \"${NPM_CONFIG_USERCONFIG:-}\" = \"$RUNNER_TEMP/.npmrc\" ] && [ \"$(\"${clean[@]}\" \"$npm\" config get userconfig)\" = \"$RUNNER_TEMP/.npmrc\" ] || { echo \"::error::the npm userconfig is not setup-node's file; refusing. Nothing was staged.\"; exit 1; }\nexpected=\"$(printf '%s\\n%s\\n%s' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' 'registry=https://registry.npmjs.org/' 'always-auth=false')\"\n[ \"$(<\"$RUNNER_TEMP/.npmrc\")\" = \"$expected\" ] || { echo \"::error::the npm userconfig is not exactly setup-node's content; refusing. Nothing was staged.\"; exit 1; }\nglobalconfig=\"$(\"${clean[@]}\" \"$npm\" config get globalconfig)\"\n[ \"$globalconfig\" = \"$(\"${clean[@]}\" \"$npm\" prefix -g)/etc/npmrc\" ] && [ ! -e \"$globalconfig\" ] && [ ! -e \"$npmroot/npmrc\" ] || { echo \"::error::an npm globalconfig or builtin npmrc is in effect; refusing. Nothing was staged.\"; exit 1; }\n";
export const GUARD_RUN = GUARD_PRE_RUN.split("clean=(").join(TOOLCHAIN_PROOF + "clean=(");
/** The toolchain proof is defined above and composed into GUARD_RUN (BN2); INSTALL_RUN carries its own copy after the pinned npm is installed. */
/** ruling A: the node identity/drift check is the first node-touch of this job's own steps (before any npm prefix/config runs node). Byte-pinned; repoCodeProblems tolerates it whole. */
export const VERIFY_NODE_RUN = "node=\"$(command -v node)\"\ncase \"$node\" in\n  \"$RUNNER_TOOL_CACHE\"/node/*) ;;\n  *) echo \"::error::node does not resolve into the runner toolcache's node; refusing. Nothing was staged.\"; exit 1 ;;\nesac\ngot=\"$(/usr/bin/openssl dgst -sha256 -binary \"$node\" | /usr/bin/openssl base64 -A)\"\n[ \"$got\" = \"cuIdSZfN8dG0BGoC0thVal765tHXNNB3Z0vGseg6EX4=\" ] || { echo \"::error::the toolcache Node 22.24.0 binary is not the pinned linux-x64 build (sha256 mismatch); refusing. Nothing was staged.\"; exit 1; }\n";
/** Step 1: the values this job received, re-checked inline (the grammar of release-plan's checkInputs). */
export const INPUTS_RUN = "safe() { local q; q=\"$(printf '%q' \"$1\")\"; printf '%s' \"${q//%/%25}\"; }\n[[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]] || { echo \"::error::version $(safe \"$VERSION\") is not X.Y.Z or X.Y.Z-rc.N\"; exit 1; }\n[[ $TAG == release-candidate || $TAG == latest ]] || { echo \"::error::tag $(safe \"$TAG\") is not release-candidate or latest\"; exit 1; }\n[[ $SHA512 =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]] || { echo \"::error::the package job's tarball_sha512 $(safe \"$SHA512\") is empty or malformed\"; exit 1; }\n[[ $PLAN_SHA512 == \"$SHA512\" ]] || { echo \"::error::the plan job's re-verified sha512 is not the package job's digest\"; exit 1; }\n[[ $ARTIFACT_ID =~ ^[0-9]{1,18}$ ]] || { echo \"::error::the package job's artifact_id $(safe \"$ARTIFACT_ID\") is empty or not a number\"; exit 1; }\n";
/** The npm pin that carries `npm stage` and the G2 presence assertion, inline. */
/**
 * BN2/NB2: the install step. Its pre-install guard is GUARD_PRE_RUN (no tree proof yet: the pinned npm
 * is not installed), and its own toolchain proof runs right after the install, before `npm stage
 * publish --help`. The bundled npm that runs the pre-install `$npm prefix`/`config` calls is the toolcache
 * node's own npm, so it sits under the ruling-A anchor: the node binary those calls execute is the one
 * the identity step and the proof hash.
 */
export const INSTALL_RUN = GUARD_PRE_RUN + "/usr/bin/curl -sS --proto =https -o \"$RUNNER_TEMP/npm-12.2.3.tgz\" 'https://registry.npmjs.org/npm/-/npm-12.2.3.tgz' || { echo \"::error::could not fetch the pinned tarball; refusing. Nothing was staged.\"; exit 1; }\nnpmsha=\"sha512-$(/usr/bin/openssl dgst -sha512 -binary \"$RUNNER_TEMP/npm-12.2.3.tgz\" | /usr/bin/openssl base64 -A)\"\n[ \"$npmsha\" = \"" + NPM_INTEGRITY + "\" ] || { echo \"::error::the fetched tarball is not the pinned bytes (sha512 mismatch); refusing. Nothing was staged.\"; exit 1; }\n\"${clean[@]}\" \"$npm\" install -g \"$RUNNER_TEMP/npm-12.2.3.tgz\" --ignore-scripts\n" + TOOLCHAIN_PROOF + "\"${clean[@]}\" \"$npm\" stage publish --help > /dev/null || { echo \"::error::the stage command is missing from this toolchain. Nothing was staged.\"; exit 1; }\n";
/** The artifact's sha512 against the PRODUCER's digest, in inline bash with absolute tool paths. */
export const VERIFY_RUN = "tarball=\"dl/opum-ai-core-${VERSION}.tgz\"\n[ \"$(/usr/bin/find dl -mindepth 1)\" = \"$tarball\" ] || { echo \"::error::dl must hold exactly opum-ai-core-${VERSION}.tgz\"; exit 1; }\ngot=\"sha512-$(/usr/bin/openssl dgst -sha512 -binary \"$tarball\" | /usr/bin/openssl base64 -A)\"\n[[ \"$got\" == \"$SHA512\" ]] || { echo \"::error::the downloaded tarball is not the package job's bytes (sha512 mismatch)\"; exit 1; }\nnames=\"$(/usr/bin/tar -tzf \"$tarball\")\"\ntypes=\"$(/usr/bin/tar -tvzf \"$tarball\" | /usr/bin/cut -c1)\"\nif /usr/bin/grep -qvE '^[-d]$' <<< \"$types\"; then echo \"::error::the tarball holds a member that is not a plain file or directory; refusing. Nothing was staged.\"; exit 1; fi\nif /usr/bin/grep -qvE '^package/((([A-Za-z0-9@_+~-]|\\.[A-Za-z0-9@_+~-])[A-Za-z0-9@_.+~-]*)/)*(([A-Za-z0-9@_+~-]|\\.[A-Za-z0-9@_+~-])[A-Za-z0-9@_.+~-]*)?$' <<< \"$names\"; then echo \"::error::the tarball holds a member outside package/ or with a dot or empty path part; refusing. Nothing was staged.\"; exit 1; fi\n[ \"$(/usr/bin/grep -cx 'package/package.json' <<< \"$names\")\" = 1 ] || { echo \"::error::the tarball must hold exactly one package/package.json; refusing. Nothing was staged.\"; exit 1; }\n/usr/bin/tar -xzOf \"$tarball\" package/package.json | /usr/bin/jq -e --arg v \"$VERSION\" '.name == \"@opum-ai/core\" and .version == $v and .publishConfig == {\"access\": \"public\"}' > /dev/null || { echo \"::error::the packed manifest is not the release copy of @opum-ai/core (name, version, publishConfig exactly {access: public}); refusing. Nothing was staged.\"; exit 1; }\n";
/** The skip-check release-plan `staged` did, as one pinned jq filter: a list of objects with a string version, none equal to $v. */
export const STAGED_JQ = "type == \"array\" and all(.[]; type == \"object\" and (.version | type) == \"string\") and (any(.[]; .version == $v) | not)";
export const TOKEN_RUN = GUARD_RUN + "token=\"$(printf '%s' \"${NODE_AUTH_TOKEN:-}\" | /usr/bin/tr -d '[:space:]')\"\ncase \"$token\" in\n  \"\"|undefined|null|XXXXX-XXXXX-XXXXX-XXXXX)\n    echo \"::error::the npm-release environment's NPM_STAGE_TOKEN secret is empty or a placeholder. Nothing was staged.\"\n    exit 1 ;;\nesac\necho \"the stage-only token is present (${#token} characters; the value is never printed)\"\n/usr/bin/env -i \"PATH=$bin:/usr/bin:/bin\" \"HOME=$HOME\" \"NPM_CONFIG_USERCONFIG=$RUNNER_TEMP/.npmrc\" \"NODE_AUTH_TOKEN=$NODE_AUTH_TOKEN\" \"$npm\" stage list @opum-ai/core --json --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ > staged.json\n/usr/bin/env -u NODE_AUTH_TOKEN /usr/bin/jq -e --arg v \"$VERSION\" 'type == \"array\" and all(.[]; type == \"object\" and (.version | type) == \"string\") and (any(.[]; .version == $v) | not)' staged.json > /dev/null || { echo \"::error::the staged list is unreadable or already holds this version; refusing to restage. Nothing was staged.\"; exit 1; }\n";
/** The npm names npm 12.2.3's provenance and OIDC code read (libnpmpublish provenance.js; lib/utils/oidc.js). */
export const OIDC_NAMES = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "GITHUB_ACTIONS", "GITHUB_EVENT_NAME", "GITHUB_REF", "GITHUB_REPOSITORY", "GITHUB_REPOSITORY_ID", "GITHUB_REPOSITORY_OWNER_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_RUN_ID", "GITHUB_SERVER_URL", "GITHUB_SHA", "GITHUB_WORKFLOW_REF", "RUNNER_ENVIRONMENT"];
export const STAGE_RUN = GUARD_RUN + "tarball=\"dl/opum-ai-core-${VERSION}.tgz\"\ngot=\"sha512-$(/usr/bin/openssl dgst -sha512 -binary \"$tarball\" | /usr/bin/openssl base64 -A)\"\n[[ \"$got\" == \"$SHA512\" ]] || { echo \"::error::the tarball bytes changed since verification (sha512 mismatch immediately before publish); refusing. Nothing was staged.\"; exit 1; }\n/usr/bin/env -i \"PATH=$bin:/usr/bin:/bin\" \"HOME=$HOME\" \"NPM_CONFIG_USERCONFIG=$RUNNER_TEMP/.npmrc\" \"NODE_AUTH_TOKEN=$NODE_AUTH_TOKEN\" \"ACTIONS_ID_TOKEN_REQUEST_URL=$ACTIONS_ID_TOKEN_REQUEST_URL\" \"ACTIONS_ID_TOKEN_REQUEST_TOKEN=$ACTIONS_ID_TOKEN_REQUEST_TOKEN\" \"GITHUB_ACTIONS=$GITHUB_ACTIONS\" \"GITHUB_EVENT_NAME=$GITHUB_EVENT_NAME\" \"GITHUB_REF=$GITHUB_REF\" \"GITHUB_REPOSITORY=$GITHUB_REPOSITORY\" \"GITHUB_REPOSITORY_ID=$GITHUB_REPOSITORY_ID\" \"GITHUB_REPOSITORY_OWNER_ID=$GITHUB_REPOSITORY_OWNER_ID\" \"GITHUB_RUN_ATTEMPT=$GITHUB_RUN_ATTEMPT\" \"GITHUB_RUN_ID=$GITHUB_RUN_ID\" \"GITHUB_SERVER_URL=$GITHUB_SERVER_URL\" \"GITHUB_SHA=$GITHUB_SHA\" \"GITHUB_WORKFLOW_REF=$GITHUB_WORKFLOW_REF\" \"RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT\" \"$npm\" stage publish \"./dl/opum-ai-core-${VERSION}.tgz\" --provenance --access public --ignore-scripts --tag \"$TAG\" --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n";
/**
 * OCORE-24 fence 3: npm's publish reads a tarball through pacote, which extracts with npm's bundled
 * node-tar (strip:1, last package.json wins) -- NOT with GNU tar. The credential job therefore runs
 * ONE inline `"$node" -e` (the toolcache node, this exact script, no token in its environment) that
 * requires ONLY npm 12.2.3's bundled pacote and tar by absolute path under the toolcache npm, lists
 * the members in node-tar STRICT mode (any warn refuses), prints the manifest pacote reads for the
 * jq rule, and refuses unless node-tar's member list equals GNU tar's. The jq rule refuses a manifest
 * that is not the release copy or that carries a top-level `tag` (libnpmpublish publish.js:115 uses
 * manifest.tag over the --tag option). These bytes are pinned so they can only be removed, never
 * softened; `NODETAR_NODE_CALL` is the only node invocation `repoCodeProblems` tolerates.
 */
export const NODETAR_BODY = "tarball=\"$PWD/dl/opum-ai-core-${VERSION}.tgz\"\nwork=\"$RUNNER_TEMP/ocore24-work\"\nrm -rf \"$work\"\nmkdir -p \"$work\"\nmembers=\"$work/members.txt\"\nmanifest=\"$work/manifest.json\"\n( cd \"$work\" && /usr/bin/env -i \"PATH=$bin:/usr/bin:/bin\" \"HOME=$HOME\" \"$node\" -e 'const fs=require(\"fs\"),path=require(\"path\");const a=process.argv.slice(1);if(!path.isAbsolute(a[0])||!path.isAbsolute(a[1])){console.error(\"the tarball and npm root must be absolute paths\");process.exit(1)}const tar=require(path.join(a[1],\"node_modules/tar\"));const pacote=require(path.join(a[1],\"node_modules/pacote\"));(async()=>{const m=[];await tar.t({file:a[0],strict:true,onentry:e=>m.push(e.path)});fs.writeFileSync(a[2],m.map(y=>y+\"\\n\").join(\"\"));const exp=[\"package/LICENSE\",\"package/README.md\",\"package/bin/opum.cjs\",\"package/dist/cli.d.ts\",\"package/dist/cli.js\",\"package/dist/contract/envelope.d.ts\",\"package/dist/contract/envelope.js\",\"package/dist/contract/exit-codes.d.ts\",\"package/dist/contract/exit-codes.js\",\"package/dist/contract/index.d.ts\",\"package/dist/contract/index.js\",\"package/dist/contract/output-mode.d.ts\",\"package/dist/contract/output-mode.js\",\"package/dist/index.d.ts\",\"package/dist/index.js\",\"package/dist/installer/commands-answer.d.ts\",\"package/dist/installer/commands-answer.js\",\"package/dist/installer/install.d.ts\",\"package/dist/installer/install.js\",\"package/dist/installer/package-manager.d.ts\",\"package/dist/installer/package-manager.js\",\"package/dist/installer/powershell.d.ts\",\"package/dist/installer/powershell.js\",\"package/dist/launcher/presence.d.ts\",\"package/dist/launcher/presence.js\",\"package/dist/launcher/start-program.d.ts\",\"package/dist/launcher/start-program.js\",\"package/dist/modules/known-modules.d.ts\",\"package/dist/modules/known-modules.js\",\"package/dist/setup/agents.d.ts\",\"package/dist/setup/agents.js\",\"package/dist/setup/checks.d.ts\",\"package/dist/setup/checks.js\",\"package/dist/setup/options.d.ts\",\"package/dist/setup/options.js\",\"package/dist/setup/plan.d.ts\",\"package/dist/setup/plan.js\",\"package/dist/setup/questions.d.ts\",\"package/dist/setup/questions.js\",\"package/dist/setup/run.d.ts\",\"package/dist/setup/run.js\",\"package/dist/setup/skills.d.ts\",\"package/dist/setup/skills.js\",\"package/dist/setup/texts.d.ts\",\"package/dist/setup/texts.js\",\"package/dist/setup/types.d.ts\",\"package/dist/setup/types.js\",\"package/package.json\"];const g=[...m].sort(),x=[...exp].sort();if(g.length!==x.length||g.some((v,i)=>v!==x[i])){console.error(\"member set is not the expected package files\");process.exit(1)}const p=await pacote.manifest(\"file:\"+path.resolve(a[0]),{fullMetadata:true,fullReadJson:true,cache:path.join(path.dirname(a[2]),\"npmcache\")});fs.writeFileSync(a[3],JSON.stringify(p));})().catch(e=>{console.error(e&&e.message||e);process.exit(1)});' -- \"$tarball\" \"$npmroot\" \"$members\" \"$manifest\" ) || { echo \"::error::node-tar, pacote or the member-set check refused the tarball; refusing. Nothing was staged.\"; exit 1; }\ngnu=\"$(/usr/bin/tar -tzf \"$tarball\")\" || { echo \"::error::GNU tar could not read the tarball; refusing. Nothing was staged.\"; exit 1; }\n[ \"$gnu\" = \"$(<\"$members\")\" ] || { echo \"::error::node-tar and GNU tar read different members from the tarball; refusing. Nothing was staged.\"; exit 1; }\n/usr/bin/jq -e --arg v \"$VERSION\" '(.name==\"@opum-ai/core\") and (.version==$v) and (.publishConfig=={\"access\":\"public\"}) and (has(\"tag\")|not)' \"$manifest\" > /dev/null || { echo \"::error::the manifest pacote reads is not the release copy (name, version, publishConfig exactly {access: public}, no top-level tag); refusing. Nothing was staged.\"; exit 1; }\n";
const NODE_CALL_AT = NODETAR_BODY.indexOf('"$node" -e ');
/** The one node invocation the credential job may run: the toolcache binary, this exact script, no repo file. */
export const NODETAR_NODE_CALL = NODETAR_BODY.slice(NODE_CALL_AT, NODETAR_BODY.indexOf('"$manifest"', NODE_CALL_AT) + '"$manifest"'.length);
/** The whole step: the guard, then the node-tar parity and manifest-key check (no secret in this step). */
export const NODETAR_RUN = GUARD_RUN + NODETAR_BODY;
/** The one place `$node` is HASHED (not run) in the install step; removed before tokenising so hashing the pinned binary is allowed and any other `$node` is still refused. */
/** The install step's node-hash check is now part of TOOLCHAIN_PROOF (the node-tar and stage steps reuse it). */
/** The fail-closed refusal step, pinned byte for byte: if it is ever re-armed it can only be that text. OCORE-24 PR 2 removed it from release.yml; the armed form is still exercisable through workflowProblemsWithRoute({armed:true}). */
export const REFUSAL_RUN = "echo \"::error::the credential job is closed: OCORE-24 PR 2 has not removed this step yet, so nothing can be staged. Nothing was staged.\"\nexit 1\n";
/**
 * `ARMED` is a constant of this module, never a caller option: the shipped release.yml has step 0
 * removed (OCORE-24 PR 2, with the route-complete test), so this is false and the real file is scanned
 * disarmed. Only the armed form — step 0 present as exactly REFUSAL_RUN — is accepted when it is true;
 * tests pass {armed:true} to prove that side. It is flipped, not deleted, so both states stay provable.
 */
export const ARMED = false;
/** The plan job's run texts (secret-free; they run repository code, so they live outside the credential job). */
export const PLAN_HEAD_RUN = "test \"$(git rev-parse HEAD)\" = \"$PROVEN\"\ntest \"$PROVEN\" = \"$GITHUB_SHA\"\n";
export const PLAN_VERIFY_RUN = "node scripts/release-plan.mjs inputs --version \"$VERSION\" --tag \"$TAG\" --proven-sha \"$PROVEN\" --sha512 \"$SHA512\"\ntarball=\"dl/opum-ai-core-${VERSION}.tgz\"\n[ \"$(find dl -mindepth 1)\" = \"$tarball\" ] || { echo \"::error::dl must hold exactly opum-ai-core-${VERSION}.tgz\"; exit 1; }\ngot=\"sha512-$(openssl dgst -sha512 -binary \"$tarball\" | openssl base64 -A)\"\n[[ \"$got\" == \"$SHA512\" ]] || { echo \"::error::the downloaded tarball is not the package job's bytes (sha512 mismatch)\"; exit 1; }\nnames=\"$(tar -tzf \"$tarball\")\"\ntypes=\"$(tar -tvzf \"$tarball\" | cut -c1)\"\nif grep -qvE '^[-d]$' <<< \"$types\"; then echo \"::error::the tarball holds a member that is not a plain file or directory; refusing. Nothing was staged.\"; exit 1; fi\nif grep -qvE '^package/((([A-Za-z0-9@_+~-]|\\.[A-Za-z0-9@_+~-])[A-Za-z0-9@_.+~-]*)/)*(([A-Za-z0-9@_+~-]|\\.[A-Za-z0-9@_+~-])[A-Za-z0-9@_.+~-]*)?$' <<< \"$names\"; then echo \"::error::the tarball holds a member outside package/ or with a dot or empty path part; refusing. Nothing was staged.\"; exit 1; fi\n[ \"$(grep -cx 'package/package.json' <<< \"$names\")\" = 1 ] || { echo \"::error::the tarball must hold exactly one package/package.json; refusing. Nothing was staged.\"; exit 1; }\ntar -xzOf \"$tarball\" package/package.json > manifest.json\nnode scripts/release-plan.mjs tarball --manifest manifest.json --version \"$VERSION\"\n{\n  echo \"version=$VERSION\"\n  echo \"tag=$TAG\"\n  echo \"sha512=$got\"\n} >> \"$GITHUB_OUTPUT\"\n";
export const PLAN_REGISTRY_RUN = "status=\"$(curl -sS --proto =https -o packument.json -w '%{http_code}' 'https://registry.npmjs.org/@opum-ai%2fcore')\"\nnode scripts/release-plan.mjs plan --version \"$VERSION\" --tag \"$TAG\" --status \"$status\" --packument packument.json\n";
/** The environment-policy preflight, in the secret-free plan job before the credential job. */
export const PREFLIGHT_RUN = "api=\"https://api.github.com/repos/$REPO/environments/npm-release\"\nenvironment_status=\"$(curl -sS --proto =https -o environment.json -w '%{http_code}' -H @- -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \"$api\" <<< \"Authorization: Bearer $GH_TOKEN\")\"\nbranches_status=\"$(curl -sS --proto =https -o branch-policies.json -w '%{http_code}' -H @- -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \"$api/deployment-branch-policies\" <<< \"Authorization: Bearer $GH_TOKEN\")\"\nenv -u GH_TOKEN node scripts/release-plan.mjs environment --status \"$environment_status\" --policy environment.json --branches-status \"$branches_status\" --branches branch-policies.json\n";

type Step = Record<string, any>;
const runOf = (step: Step | undefined) => String(step?.run ?? "");
const isCheckout = (step: Step | undefined) => /actions\/checkout/.test(step?.uses ?? "");
/** Exact job key sets: nothing else (container, services, outputs on the credential job) may carry a secret or start before the first step. */
export const PUBLISH_KEYS = ["name", "needs", "if", "runs-on", "timeout-minutes", "environment", "concurrency", "permissions", "env", "steps"];
export const PLAN_KEYS = ["name", "needs", "if", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"];
/** OCORE-40: the pack-only candidate job's exact key set. No environment, container, services or outputs. */
export const CANDIDATE_KEYS = ["name", "needs", "if", "runs-on", "timeout-minutes", "permissions", "steps"];
export const JOB_NAMES = ["gate", "package", "candidate", "plan", "publish", "next-step"];
/** OCORE-40 (DEC-317 a13): the mode guard that keeps every release-only job off the candidate path. */
export const RELEASE_ONLY_IF = "needs.gate.outputs.mode == 'release'";
export const CANDIDATE_IF = "needs.gate.outputs.mode == 'candidate'";
const PKG_ARTIFACT = "${{ needs.package.outputs.artifact_id }}";
const VERSION_EXPR = "${{ inputs.version }}";
const UPLOAD = "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02";
/** OCORE-42: the gate resolver's whole run text, pinned byte for byte (N1 of the OCORE-40 review). */
export const RESOLVE_RUN = "# An untrusted value is escaped before it reaches a workflow command:\n# %q makes it one line, and a literal % would start an escape sequence.\nsafe() { local q; q=\"$(printf '%q' \"$1\")\"; printf '%s' \"${q//%/%25}\"; }\ncase \"$MODE\" in\n  release)\n    # The staged publish path is main only (DEC-331 a7).\n    if [[ \"$REF\" != \"refs/heads/main\" ]]; then\n      echo \"::error::release.yml must be dispatched from main, not $(safe \"$REF\")\"\n      exit 1\n    fi\n    if ! [[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]]; then\n      echo \"::error::version $(safe \"$VERSION\") is not X.Y.Z or X.Y.Z-rc.N\"\n      exit 1\n    fi\n    ;;\n  candidate)\n    # A candidate is packed from a NAMED BRANCH ref, never a tag ref\n    # (DEC-317 a13). It reaches no registry write: the release-only jobs are\n    # gated on mode == release below.\n    if [[ \"$REF\" == refs/tags/* ]]; then\n      echo \"::error::a candidate must be dispatched from a named branch ref, never a tag: $(safe \"$REF\")\"\n      exit 1\n    fi\n    if [[ \"$REF\" != refs/heads/* ]]; then\n      echo \"::error::a candidate must be dispatched from a named branch ref (refs/heads/<name>), not $(safe \"$REF\")\"\n      exit 1\n    fi\n    if ! [[ $VERSION =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.[1-9][0-9]*)?$ ]]; then\n      echo \"::error::a candidate version $(safe \"$VERSION\") is not X.Y.Z (the qualifying release version) or X.Y.Z-rc.N (for trying out)\"\n      exit 1\n    fi\n    if [ -z \"$N\" ]; then\n      echo \"::error::a candidate dispatch needs candidate_n, the candidate label N its receipt carries\"\n      exit 1\n    fi\n    ;;\n  *)\n    echo \"::error::mode $(safe \"$MODE\") is not release or candidate\"\n    exit 1\n    ;;\nesac\nif [ -n \"$CANDIDATE_RUN_ID\" ] && ! [[ $CANDIDATE_RUN_ID =~ ^[1-9][0-9]{0,17}$ ]]; then\n  echo \"::error::candidate_run_id $(safe \"$CANDIDATE_RUN_ID\") is not a plain positive integer\"\n  exit 1\nfi\nif [ -n \"$CANDIDATE_RUN_ID\" ] && [ \"$MODE\" != release ]; then\n  echo \"::error::candidate_run_id is release-mode only; a candidate dispatch packs and attests its own bytes\"\n  exit 1\nfi\nif [ -n \"$N\" ] && ! [[ $N =~ ^[1-9][0-9]*$ ]]; then\n  echo \"::error::candidate_n $(safe \"$N\") is not a positive integer\"\n  exit 1\nfi\nif ! [[ \"$SHA\" =~ ^[0-9a-f]{40}$ ]]; then\n  echo \"::error::the dispatched sha $(safe \"$SHA\") is not 40 lowercase hex characters\"\n  exit 1\nfi\necho \"mode=$MODE\" >> \"$GITHUB_OUTPUT\"\necho \"proven_sha=$SHA\" >> \"$GITHUB_OUTPUT\"\n";
/** The resolve step's exact env: the mode, ref, sha, version and the two candidate inputs it validates, and nothing else. */
export const RESOLVE_ENV = {
  REF: "${{ github.ref }}",
  SHA: "${{ github.sha }}",
  MODE: "${{ inputs.mode }}",
  VERSION: "${{ inputs.version }}",
  CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
  N: "${{ inputs.candidate_n }}",
};
/**
 * OCORE-43 (N1 of the OCORE-42 review): the release which-run proof step's run text, byte for
 * byte. Removing the dead GITHUB_OUTPUT grep also removed the incidental failure that made an
 * empty proof fail the step, so the proof could be softened with `|| true` or by dropping
 * pipefail and stay green. Pinned here, with both mutants red in the tests.
 */
export const PROOF_RUN = "gh api \"repos/$REPO/actions/workflows/ci.yml/runs?head_sha=$SHA&per_page=100\" --jq '.workflow_runs' > runs.json\nnode scripts/prove-run.mjs --runs-json runs.json --path .github/workflows/ci.yml \\\n  --event push --head-repository \"$REPO\" --head-sha \"$SHA\" | tee proof.txt\n";
export const PROOF_ENV = { GH_TOKEN: "${{ github.token }}", REPO: "${{ github.repository }}", SHA: "${{ github.sha }}" };
/** OCORE-40: the candidate job's run texts, pinned byte for byte so `|| true` cannot soften a check. */
export const CANDIDATE_HEAD_RUN = 'test "$(git rev-parse HEAD)" = "$PROVEN"\ntest "$PROVEN" = "$GITHUB_SHA"\n';
/** OCORE-102: the shells the test suite starts install.sh in, installed before it as in ci.yml. */
export const TEST_SHELLS_RUN = "sudo apt-get update\nsudo apt-get install -y zsh busybox\n";
export const CANDIDATE_BUILD_RUN = "bun install --frozen-lockfile --ignore-scripts\nbun run typecheck\nbun test\nbun run build\nnode scripts/check-package.mjs\n";
export const CANDIDATE_PREPARE_RUN = 'node scripts/prepare-release-manifest.mjs "$VERSION"';
export const CANDIDATE_CHECK_RUN = 'node scripts/check-package.mjs --release "$VERSION"\nnode scripts/smoke-packed.mjs\n';
export const CANDIDATE_PACK_RUN = 'mkdir candidate-out\nnpm pack --ignore-scripts --pack-destination candidate-out\ntarball="candidate-out/opum-ai-core-${VERSION}.tgz"\ntest -f "$tarball"\nintegrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"\necho "integrity=$integrity" >> "$GITHUB_OUTPUT"\necho "tarball $tarball $integrity at $PROVEN" >> "$GITHUB_STEP_SUMMARY"\n';
export const CANDIDATE_RECEIPT_RUN = "mkdir candidate-receipt\nnode scripts/candidate-receipt.mjs \\\n  --repository \"$REPOSITORY\" \\\n  --workflow-ref \"$WORKFLOW_REF\" \\\n  --run-id \"$RUN_ID\" \\\n  --run-attempt \"$RUN_ATTEMPT\" \\\n  --ref \"$REF\" \\\n  --sha \"$SHA\" \\\n  --name \"@opum-ai/core\" \\\n  --version \"$VERSION\" \\\n  --tarball \"candidate-out/opum-ai-core-${VERSION}.tgz\" \\\n  --integrity \"$INTEGRITY\" \\\n  --attestation-id \"$ATTESTATION_ID\" \\\n  --rc \"$N\" \\\n  --out candidate-receipt/candidate-receipt.json\necho \"candidate n=${N:-unlabelled}; run $RUN_ID; attestation $ATTESTATION_ID\" >> \"$GITHUB_STEP_SUMMARY\"\nprintf '\\n```json\\n' >> \"$GITHUB_STEP_SUMMARY\"\ncat candidate-receipt/candidate-receipt.json >> \"$GITHUB_STEP_SUMMARY\"\nprintf '```\\n' >> \"$GITHUB_STEP_SUMMARY\"\n";
export const CANDIDATE_REPROVE_RUN = 'got="sha512-$(openssl dgst -sha512 -binary "candidate-out/opum-ai-core-${VERSION}.tgz" | openssl base64 -A)"\n[[ "$got" == "$INTEGRITY" ]] || { echo "::error::the candidate tarball changed after its receipt was written (sha512 mismatch); refusing"; exit 1; }\n';
/** OCORE-43 (DEC-317 (a13) Q1 A, Q2 A): the candidate's own signed build attestation. */
export const ATTEST_USES = "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8";
const SETUP_NODE = PUBLISH_USES[1]!;
const DOWNLOAD = PUBLISH_USES[2]!;
const CHECKOUT = PUBLISH_USES[0]!;
/** OCORE-40: the candidate job's live steps, in order, each pinned whole: its uses/with, or its exact run, env and id. */
export const CANDIDATE_BODY: Want[] = [
  { uses: CHECKOUT, with: { ref: PROVEN_EXPR, "persist-credentials": false } },
  { run: CANDIDATE_HEAD_RUN, env: { PROVEN: PROVEN_EXPR } },
  { uses: "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6", with: { "bun-version-file": ".bun-version" } },
  { uses: SETUP_NODE, with: { "node-version": 22 } },
  // OCORE-43: the candidate packs with the SAME npm release mode uses, so rc and release bytes
  // come from one toolchain (the rc.1 candidate used the runner's bundled npm).
  { run: "npm install -g npm@12.2.3 --ignore-scripts" },
  // OCORE-43 N5: the pin is asserted, not assumed.
  { run: "node scripts/assert-npm-stage.mjs" },
  { run: TEST_SHELLS_RUN },
  { run: CANDIDATE_BUILD_RUN },
  { run: CANDIDATE_PREPARE_RUN, env: { VERSION: VERSION_EXPR } },
  { run: CANDIDATE_CHECK_RUN, env: { VERSION: VERSION_EXPR } },
  { id: "pack", run: CANDIDATE_PACK_RUN, env: { VERSION: VERSION_EXPR, PROVEN: PROVEN_EXPR } },
  { id: "attest", name: "Attest the packed bytes (signed build provenance at this run's SHA)", uses: ATTEST_USES, with: { "subject-path": "candidate-out/*.tgz" } },
  {
    run: CANDIDATE_RECEIPT_RUN,
    env: {
      VERSION: VERSION_EXPR,
      REPOSITORY: "${{ github.repository }}",
      WORKFLOW_REF: "${{ github.workflow_ref }}",
      RUN_ID: "${{ github.run_id }}",
      RUN_ATTEMPT: "${{ github.run_attempt }}",
      REF: "${{ github.ref }}",
      SHA: PROVEN_EXPR,
      INTEGRITY: "${{ steps.pack.outputs.integrity }}",
      ATTESTATION_ID: "${{ steps.attest.outputs.attestation-id }}",
      N: "${{ inputs.candidate_n }}",
    },
  },
  { run: CANDIDATE_REPROVE_RUN, env: { VERSION: VERSION_EXPR, INTEGRITY: "${{ steps.pack.outputs.integrity }}" } },
  { name: "Upload the candidate tarballs", uses: UPLOAD, with: { name: "candidate-tarballs", path: "candidate-out/", "if-no-files-found": "error", "retention-days": 45 } },
  { name: "Upload the candidate receipt", uses: UPLOAD, with: { name: "candidate-receipt", path: "candidate-receipt/", "if-no-files-found": "error", "retention-days": 45 } },
];

/**
 * OCORE-43 (DEC-317 (a13) Q2 A): the package job has two mutually exclusive paths. Without
 * candidate_run_id it builds and packs at the proven SHA, as before. With it, every build step is
 * skipped and the job stages the STORED candidate's bytes: it downloads the candidate run's
 * artifacts, verifies the receipt, the attestation and that the commit is the proven SHA, and
 * re-uploads the same bytes under the package job's own artifact, so plan and publish are
 * unchanged. Every step is pinned whole, including its exact guard.
 */
const GUARD_PACK = "inputs.candidate_run_id == ''";
const GUARD_CANDIDATE = "inputs.candidate_run_id != ''";
export const PACKAGE_HEAD_RUN = 'test "$(git rev-parse HEAD)" = "$PROVEN"';
export const PACKAGE_NPM_PIN_RUN = "npm install -g npm@12.2.3 --ignore-scripts";
export const PACKAGE_BUILD_RUN = "bun install --frozen-lockfile --ignore-scripts\nbun run typecheck\nbun test\nbun run build\nnode scripts/check-package.mjs\n";
export const PACKAGE_CHECK_RUN = 'node scripts/check-package.mjs --release "$VERSION"\nnode scripts/smoke-packed.mjs\n';
export const PACKAGE_PACK_RUN = 'mkdir release-out\nnpm pack --ignore-scripts --pack-destination release-out\ntest -f "release-out/opum-ai-core-${VERSION}.tgz"\n';
export const PACKAGE_STAGE_RUN = "git fetch --no-tags origin \"+refs/heads/main:refs/remotes/origin/main\" || { echo \"::error::could not read main; the staging head cannot be proven on main\"; exit 1; }\ngh api \"repos/$REPOSITORY/actions/runs/$CANDIDATE_RUN_ID\" > candidate-run.json || { echo \"::error::could not read the candidate run record; refusing\"; exit 1; }\nnode scripts/verify-candidate.mjs \\\n  --receipt candidate-receipt-dl/candidate-receipt.json \\\n  --run-json candidate-run.json \\\n  --tarball \"candidate-dl/opum-ai-core-${VERSION}.tgz\" \\\n  --repository \"$REPOSITORY\" \\\n  --run-id \"$CANDIDATE_RUN_ID\" \\\n  --sha \"$PROVEN\" \\\n  --version \"$VERSION\" \\\n  --head-reachable-from origin/main \\\n  --manifest package.json \\\n  --out release-out\n";
export const PACKAGE_ATTEST_VERIFY_RUN = "receipt=\"candidate-receipt-dl/candidate-receipt.json\"\ntarball=\"candidate-dl/opum-ai-core-${VERSION}.tgz\"\nsource_ref=\"$(/usr/bin/jq -r '.ref' \"$receipt\")\"\nsource_sha=\"$(/usr/bin/jq -r '.sha' \"$receipt\")\"\nrun_attempt=\"$(/usr/bin/jq -r '.run_attempt' \"$receipt\")\"\n/usr/bin/gh attestation verify \"$tarball\" --repo \"$REPOSITORY\" \\\n  --signer-workflow \"$REPOSITORY/.github/workflows/release.yml\" \\\n  --source-ref \"$source_ref\" --source-digest \"$source_sha\" --deny-self-hosted-runners --format json > attestation.json\n# gh emits the certificate's parsed summary, whose runInvocationURI names the run and\n# attempt; an exact comparison over every result proves the attestation is THIS run's.\nexpected=\"https://github.com/$REPOSITORY/actions/runs/$CANDIDATE_RUN_ID/attempts/$run_attempt\"\n/usr/bin/jq -e --arg u \"$expected\" 'length >= 1 and any(.[]; .verificationResult.signature.certificate.runInvocationURI == $u)' attestation.json > /dev/null || { echo \"::error::the attestation's certificate does not name the candidate run $CANDIDATE_RUN_ID attempt $run_attempt; refusing\"; exit 1; }\n";
export const PACKAGE_RECORD_RUN = "tarball=\"release-out/opum-ai-core-${VERSION}.tgz\"\n[ \"$(find release-out -mindepth 1)\" = \"$tarball\" ] || { echo \"::error::release-out must hold exactly opum-ai-core-${VERSION}.tgz; refusing to upload extra or missing files\"; exit 1; }\nsha512=\"sha512-$(openssl dgst -sha512 -binary \"$tarball\" | openssl base64 -A)\"\necho \"tarball_sha512=$sha512\" >> \"$GITHUB_OUTPUT\"\necho \"tarball $tarball $sha512 at $PROVEN\" >> \"$GITHUB_STEP_SUMMARY\"\n";
const PROVEN_PKG = "${{ needs.gate.outputs.proven_sha }}";
export const PACKAGE_BODY: Want[] = [
  { uses: CHECKOUT, with: { ref: PROVEN_EXPR, "persist-credentials": false, "fetch-depth": 0 } },
  { run: PACKAGE_HEAD_RUN, env: { PROVEN: PROVEN_EXPR } },
  { uses: "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6", if: GUARD_PACK, with: { "bun-version-file": ".bun-version" } },
  { uses: SETUP_NODE, if: GUARD_PACK, with: { "node-version": 22 } },
  { run: PACKAGE_NPM_PIN_RUN, if: GUARD_PACK },
  { run: "node scripts/assert-npm-stage.mjs", if: GUARD_PACK },
  { run: TEST_SHELLS_RUN, if: GUARD_PACK },
  { run: PACKAGE_BUILD_RUN, if: GUARD_PACK },
  { run: CANDIDATE_PREPARE_RUN, if: GUARD_PACK, env: { VERSION: VERSION_EXPR } },
  { run: PACKAGE_CHECK_RUN, if: GUARD_PACK, env: { VERSION: VERSION_EXPR } },
  { run: PACKAGE_PACK_RUN, if: GUARD_PACK, env: { VERSION: VERSION_EXPR } },
  {
    name: "Download the candidate run's stored tarballs",
    uses: DOWNLOAD,
    if: GUARD_CANDIDATE,
    with: { name: "candidate-tarballs", path: "candidate-dl", "run-id": "${{ inputs.candidate_run_id }}", "github-token": "${{ github.token }}" },
  },
  {
    name: "Download the candidate run's receipt",
    uses: DOWNLOAD,
    if: GUARD_CANDIDATE,
    with: { name: "candidate-receipt", path: "candidate-receipt-dl", "run-id": "${{ inputs.candidate_run_id }}", "github-token": "${{ github.token }}" },
  },
  {
    name: CANDIDATE_STAGE_STEP_NAME,
    run: PACKAGE_STAGE_RUN,
    if: GUARD_CANDIDATE,
    env: { GH_TOKEN: "${{ github.token }}", VERSION: VERSION_EXPR, PROVEN: PROVEN_PKG, CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}", REPOSITORY: "${{ github.repository }}" },
  },
  {
    run: PACKAGE_ATTEST_VERIFY_RUN,
    if: GUARD_CANDIDATE,
    env: { GH_TOKEN: "${{ github.token }}", VERSION: VERSION_EXPR, REPOSITORY: "${{ github.repository }}", CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}" },
  },
  {
    name: "Upload the stored candidate's receipt for the post-approval verify run",
    uses: UPLOAD,
    if: GUARD_CANDIDATE,
    with: { name: "release-candidate-receipt", path: "candidate-receipt-dl/", "if-no-files-found": "error", "retention-days": 45 },
  },
  { id: "pack", run: PACKAGE_RECORD_RUN, env: { VERSION: VERSION_EXPR, PROVEN: PROVEN_PKG } },
  { id: "upload", uses: UPLOAD, with: { name: "opum-core-release-tarball", path: "release-out/", "if-no-files-found": "error", "retention-days": 7 } },
];
const DOWNLOAD_WITH = { "artifact-ids": PKG_ARTIFACT, path: "dl", "merge-multiple": true };

type Want = { name?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string>; id?: string; if?: string };
/** The plan job's steps, in order, each pinned whole (secret-free; it runs repository code at the proven SHA). */
export const PLAN_BODY: Want[] = [
  { uses: CHECKOUT, with: { ref: PROVEN_EXPR, "persist-credentials": false } },
  { run: PLAN_HEAD_RUN, env: { PROVEN: PROVEN_EXPR } },
  { uses: SETUP_NODE, with: { "node-version": 22, "package-manager-cache": false } },
  { uses: DOWNLOAD, with: DOWNLOAD_WITH },
  { id: "verify", run: PLAN_VERIFY_RUN, env: { VERSION: "${{ inputs.version }}", TAG: "${{ inputs.tag }}", PROVEN: PROVEN_EXPR, SHA512: "${{ needs.package.outputs.tarball_sha512 }}" } },
  { run: PLAN_REGISTRY_RUN, env: { VERSION: "${{ inputs.version }}", TAG: "${{ inputs.tag }}" } },
  { run: PREFLIGHT_RUN, env: { GH_TOKEN: "${{ github.token }}", REPO: "${{ github.repository }}" } },
];
export const PLAN_OUTPUTS = { version: "${{ steps.verify.outputs.version }}", tag: "${{ steps.verify.outputs.tag }}", sha512: "${{ steps.verify.outputs.sha512 }}" };
/**
 * Fleet finding 4: the dispatch inputs are pinned exactly. An unpinned, defaulted stage/real-run input
 * (e.g. `stage: {type: boolean, default: true}`) must not be able to appear on a plain dispatch, and a
 * changed default or a loosened `required` is a reviewable change, not a silent one.
 */
export const RELEASE_INPUTS = {
  mode: {
    description:
      "release stages a stored candidate (candidate_run_id) or packs at main; candidate packs and attests a tarball from a named branch at the exact release version (or X.Y.Z-rc.N for trying out) and reaches no stage, publish, registry write, environment or secret step (OCORE-40 and OCORE-43, DEC-317 a13).",
    type: "choice",
    options: ["release", "candidate"],
    default: "release",
  },
  version: {
    description:
      "The release version: X.Y.Z (the qualifying candidate, or promotion) or X.Y.Z-rc.N (release staging of an rc, or a candidate to try out), where X.Y.Z is the version in package.json. N is a positive integer with no leading zero, never written into a package.",
    type: "string",
    required: true,
  },
  tag: {
    description:
      "The dist-tag in release mode: release-candidate stages an X.Y.Z-rc.N; latest stages the stable X.Y.Z (a stored X.Y.Z candidate, or a promotion; DEC-331 (a8)). Both refuse an absent prior latest. Ignored in candidate mode.",
    type: "choice",
    options: ["release-candidate", "latest"],
    default: "release-candidate",
  },
  candidate_run_id: {
    description:
      "Release mode only: the id of the candidate run whose stored tarball is staged instead of re-packing. Empty packs at the dispatched main commit as before.",
    type: "string",
    default: "",
  },
  candidate_n: {
    description:
      "Candidate mode only: the candidate's label, a positive integer recorded in the run summary. It never enters the package or the receipt; the run id and the integrity set identify the candidate.",
    type: "string",
    default: "",
  },
};
/**
 * The credential job's live steps, in order, each pinned whole: a uses step by exact
 * equality of its `with:`, a run step by its exact run text, env by exact keys and values. No checkout.
 * When armed, the body is every step after the pinned refusal; when disarmed (the shipped state) it is
 * the whole job and INPUTS_RUN is the first step scanned for repository code.
 */
export const PUBLISH_BODY: Want[] = [
  { run: INPUTS_RUN },
  { uses: SETUP_NODE, with: { "node-version": "22.24.0", "registry-url": "https://registry.npmjs.org", "package-manager-cache": false } },
  { run: VERIFY_NODE_RUN },
  { run: INSTALL_RUN },
  { uses: DOWNLOAD, with: DOWNLOAD_WITH },
  { run: VERIFY_RUN },
  { run: NODETAR_RUN },
  { run: GUARD_RUN },
  { run: TOKEN_RUN, env: { NODE_AUTH_TOKEN: STAGE_SECRET } },
  { run: STAGE_RUN, env: { NODE_AUTH_TOKEN: STAGE_SECRET } },
];
/** The credential job's env: exactly these names and values, all from validated needs.<job>.outputs. */
export const PUBLISH_ENV: Record<string, string> = {
  VERSION: "${{ needs.plan.outputs.version }}",
  TAG: "${{ needs.plan.outputs.tag }}",
  SHA512: "${{ needs.package.outputs.tarball_sha512 }}",
  PLAN_SHA512: "${{ needs.plan.outputs.sha512 }}",
  ARTIFACT_ID: PKG_ARTIFACT,
};
export const PUBLISH_ENV_KEYS = Object.keys(PUBLISH_ENV).sort();

const pinned = (uses: string) => /@[0-9a-f]{40}( |$)/.test(uses);

const VERIFY_PATH = join(__dirname, "..", ".github/workflows/release-verify.yml");
/** The pinned guard text legitimately names BASH_ENV, ENV and NODE_OPTIONS (to refuse them); everywhere else they are refused. */
const scrub = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === "string" ? v.split(GUARD_RUN).join("").split(GUARD_PRE_RUN).join("") : v));

/**
 * No repository code in a credential run (OCORE-24): after the pinned guard is taken out, no token may be
 * a JavaScript runtime, a package runner, a script path or a script file, and every npm call is one of
 * the four pinned invocations. Tokenised, never a substring test.
 */
const NPM_CALLS = [
  /^install -g "\$RUNNER_TEMP\/npm-12\.2\.3\.tgz" --ignore-scripts$/,
  /^stage publish --help$/,
  /^stage list @opum-ai\/core --json --registry=https:\/\/registry\.npmjs\.org\/ --@opum-ai:registry=https:\/\/registry\.npmjs\.org\/$/,
  /^stage publish "\.\/dl\/opum-ai-core-\$\{VERSION\}\.tgz" --provenance --access public --ignore-scripts --tag "\$TAG" --registry=https:\/\/registry\.npmjs\.org\/ --@opum-ai:registry=https:\/\/registry\.npmjs\.org\/$/,
];
export function repoCodeProblems(run: string): string[] {
  const problems: string[] = [];
  const rest = run.split(GUARD_RUN).join("").split(GUARD_PRE_RUN).join("").split(TOOLCHAIN_PROOF).join("").split(VERIFY_NODE_RUN).join("").split(NODETAR_NODE_CALL).join("");
  for (const raw of rest.split(/[\s;|&(){}<>=]+/)) {
    const token = raw.replace(/["']/g, ""); // N5: strip quotes everywhere so `no''de` is caught
    const base = token.split("/").pop() ?? "";
    // a runtime, whether named literally (node) or through a shell variable ("$node"): the ONE pinned
    // node call has already been removed above, so any remaining node/bun/etc. token is a refusal
    const runtime = /^\$?\{?(node|nodejs|bun|bunx|npx|tsc|yarn|pnpm|corepack|deno|python3?|ruby|perl)\}?$/;
    const runtimeName = (s: string) => s.replace(/^\$?\{?|\}?$/g, "");
    if (runtime.test(base)) problems.push(`runs ${runtimeName(base)}`);
    else if (runtime.test(token)) problems.push(`runs ${runtimeName(token)}`);
    else if (/(^|\/)scripts\//.test(token) || /\.(mjs|cjs|js|ts|sh|py)$/.test(token)) problems.push(`names the script or file ${token}`);
    else if (token === "npm") problems.push("calls a bare npm");
  }
  for (const line of rest.split("\n")) {
    const at = line.indexOf('"$npm" ');
    if (at === -1) continue;
    const call = line.slice(at + '"$npm" '.length).split(/ (?:>|\|\|) /)[0] ?? "";
    if (!NPM_CALLS.some((re) => re.test(call))) problems.push(`an npm call outside the four pinned forms: ${call}`);
  }
  return problems;
}

/**
 * Every structural problem in a release workflow text AND in the release route it depends on:
 * release-verify.yml (G3, finalize and its peel), which this function READS FROM DISK ITSELF.
 * There is no caller-supplied route, result or switch: an option such as `{ route: [] }` is ignored.
 */
export function workflowProblems(source: string): string[] {
  return workflowProblemsWithRoute(source, readFileSync(VERIFY_PATH, "utf8"), { armed: ARMED });
}

/** Pins a job's steps against a Want list; returns the problems, labelled with the job and step number. */
function pinSteps(label: string, body: Step[], want: Want[]): string[] {
  const problems: string[] = [];
  if (body.length !== want.length) problems.push(`the ${label} job has ${body.length} live steps, expected exactly ${want.length}`);
  body.forEach((step, i) => {
    const w = want[i];
    if (w === undefined) return;
    const wantKeys = w.uses
      ? ["uses", "with", ...(w.name !== undefined ? ["name"] : []), ...(w.id !== undefined ? ["id"] : []), ...(w.if !== undefined ? ["if"] : [])]
      : ["name", "shell", "run", ...(w.env ? ["env"] : []), ...(w.id ? ["id"] : []), ...(w.if !== undefined ? ["if"] : [])];
    if (Object.keys(step).sort().join() !== wantKeys.sort().join()) problems.push(`${label} step ${i + 1} keys [${Object.keys(step)}] are not exactly [${wantKeys}]`);
    if (w.if !== undefined && step.if !== w.if) problems.push(`${label} step ${i + 1} if: is ${JSON.stringify(step.if)}, not exactly ${JSON.stringify(w.if)}`);
    if (w.name !== undefined && step.name !== w.name) problems.push(`${label} step ${i + 1} name is not ${JSON.stringify(w.name)}`);
    if (w.uses !== undefined) {
      if (w.name !== undefined && step.name !== w.name) problems.push(`${label} step ${i + 1} name is not ${JSON.stringify(w.name)}`);
      if (String(step.uses).split(" ")[0] !== w.uses) problems.push(`${label} step ${i + 1} is not ${w.uses}`);
      if (canon(step.with) !== canon(w.with)) problems.push(`${label} step ${i + 1} (${w.uses.split("@")[0]}) with: is not exactly its pinned keys and values`);
    } else {
      if (runOf(step) !== w.run) problems.push(`${label} step ${i + 1} run text is not byte for byte its pinned text`);
      if (canon(step.env) !== canon(w.env)) problems.push(`${label} step ${i + 1} env is not exactly its pinned env`);
      if (w.id !== undefined && step.id !== w.id) problems.push(`${label} step ${i + 1} id is not ${w.id}`);
    }
  });
  return problems;
}

/** As workflowProblems, over a given release-verify.yml TEXT (never a result), so a red route can be proved. */
export function workflowProblemsWithRoute(source: string, routeSource: string, { armed = ARMED }: { armed?: boolean | undefined } = {}): string[] {
  const problems: string[] = yamlKeyProblems(source);
  for (const problem of verifyWorkflowProblems(routeSource)) problems.push(`release-verify.yml: ${problem}`);
  const doc = Bun.YAML.parse(source) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: Record<string, any>;
  };
  const whole = JSON.stringify(doc);
  if (/\bnpm publish\b/.test(whole)) problems.push("a bare npm publish appears");
  // Everything but the publish and candidate jobs (workflow-level env and defaults, gate, package, plan)
  // holds no secret, no id-token and no npm token variable. The candidate holds id-token and
  // attestations write for its own signed attestation only, checked exactly below.
  const { [PUBLISH]: _publish, candidate: _candidate, ...otherJobs } = doc.jobs;
  const outside = JSON.stringify({ ...doc, jobs: otherJobs });
  if (/secrets/i.test(outside)) problems.push("a secret is read outside the publish job");
  if (/id-token/i.test(outside)) problems.push("id-token appears outside the publish job");
  if (/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN/i.test(outside)) problems.push("an npm token variable appears outside the publish job");
  // These variables each make a runner or a shell run code of the caller's choosing.
  // Fleet finding 4: test the quote-stripped body too, so `BASH_"ENV"` (which bash resolves to
  // BASH_ENV in an export) cannot evade the word check.
  const scrubbed = scrub(doc);
  const stripped = scrubbed.replace(/\\/g, "").replace(/["']/g, "");
  if (/BASH_ENV|NODE_OPTIONS|GITHUB_ENV|GITHUB_PATH|\bENV\b/.test(scrubbed) || /BASH_ENV|NODE_OPTIONS|GITHUB_ENV|GITHUB_PATH|\bENV\b/.test(stripped))
    problems.push("BASH_ENV, ENV, NODE_OPTIONS, GITHUB_ENV or GITHUB_PATH appears in the workflow (quote-split spellings included)");
  if ((doc as any).env !== undefined) problems.push("the workflow has a workflow-level env");
  if ((doc as any).defaults !== undefined) problems.push("the workflow has workflow-level defaults");
  // The attestation step's own `--deny-self-hosted-runners` flag is not a runner label; it is a
  // refusal, so it is stripped before the self-hosted check.
  if (/self-hosted/.test(whole.replace(/--deny-self-hosted-runners/g, ""))) problems.push("a self-hosted runner");
  if (Object.keys(doc.on).join() !== "workflow_dispatch") problems.push("trigger is not workflow_dispatch only");
  // Fleet finding 4: pin the dispatch block whole, so no extra or defaulted input can appear.
  const dispatch = (doc as any).on?.workflow_dispatch;
  if (typeof dispatch !== "object" || dispatch === null || Array.isArray(dispatch)) problems.push("workflow_dispatch is not a mapping");
  else if (canon(dispatch) !== canon({ inputs: RELEASE_INPUTS })) problems.push("the workflow_dispatch inputs are not exactly the pinned mode, version, tag, candidate_run_id and candidate_n inputs");
  if (JSON.stringify(doc.permissions) !== '{"contents":"read"}') problems.push("workflow-level permissions are not exactly contents: read");
  if (Object.keys(doc.jobs).join() !== JOB_NAMES.join()) problems.push(`the job names are [${Object.keys(doc.jobs)}], not exactly [${JOB_NAMES}]`);

  // OCORE-40 (DEC-317 a13): the mode gate. Every release-only job carries exactly the release
  // guard, so a candidate dispatch reaches no package, plan, stage, publish, environment or
  // credential step. The which-run proof is release-only too: a candidate is tied to its ref and
  // sha by the receipt, not by the DEC-331 which-run proof.
  for (const name of ["package", "plan", "publish", "next-step"]) {
    const job = doc.jobs[name];
    if (job !== undefined && job.if !== RELEASE_ONLY_IF)
      problems.push(`job ${name} is not gated on exactly the release mode (if: ${JSON.stringify(job.if)})`);
  }
  const proveStep = (doc.jobs.gate?.steps ?? []).find((step: Step) => runOf(step).includes("prove-run.mjs")) as Step | undefined;
  if (proveStep !== undefined && proveStep.if !== "steps.resolve.outputs.mode == 'release'")
    problems.push("the which-run proof is not gated on exactly the release mode");

  for (const [name, job] of Object.entries(doc.jobs)) {
    const text = JSON.stringify(job);
    const credentialed = name === PUBLISH;
    const attested = name === "candidate";
    if (job["runs-on"] !== "ubuntu-latest") problems.push(`job ${name} runs-on is ${JSON.stringify(job["runs-on"])}, not exactly "ubuntu-latest"`);
    // Permissions: a mapping of scope -> level (never a scalar), read everywhere; id-token: write on
    // the publish job and on the candidate (which signs its own attestation), attestations: write on
    // the candidate alone.
    const permissions = job.permissions;
    if (permissions !== undefined && (typeof permissions !== "object" || permissions === null || Array.isArray(permissions))) {
      problems.push(`job ${name}: permissions is ${JSON.stringify(permissions)}, not a mapping of scope to level`);
    } else {
      for (const [perm, level] of Object.entries(permissions ?? {})) {
        const allowedWrite =
          (credentialed && perm === "id-token" && level === "write") ||
          (attested && (perm === "id-token" || perm === "attestations") && level === "write");
        if (typeof level !== "string" || (!allowedWrite && level !== "read"))
          problems.push(`job ${name}: permission ${perm} is ${JSON.stringify(level)}`);
      }
    }
    if (!credentialed && !attested && /id-token/i.test(text)) problems.push(`job ${name} mentions id-token`);
    if (/working-directory/.test(text)) problems.push(`job ${name} sets a working-directory`);
    // The environment, the secret and the publish command belong to the publish job alone.
    if (credentialed) {
      if (job.environment !== "npm-release") problems.push("the publish job is not in the npm-release environment");
      if (canon(job.permissions) !== canon({ contents: "read", "id-token": "write" })) problems.push("the publish job permissions are not exactly contents: read and id-token: write");
      const extraKeys = Object.keys(job).filter((key) => !PUBLISH_KEYS.includes(key));
      if (extraKeys.length || PUBLISH_KEYS.some((key) => !(key in job))) problems.push(`the publish job keys are not exactly [${PUBLISH_KEYS}] (found [${Object.keys(job)}]): no container, services or outputs`);
      if (Object.keys(job.env ?? {}).sort().join() !== PUBLISH_ENV_KEYS.join()) problems.push(`the publish job env keys are not exactly ${PUBLISH_ENV_KEYS.join(", ")}`);
      for (const step of job.steps ?? []) {
        if (isCheckout(step)) problems.push("the publish job has a checkout: it must run no repository code");
        if (step.uses !== undefined && ![SETUP_NODE, DOWNLOAD].includes(String(step.uses).split(" ")[0] ?? "")) problems.push(`the publish job runs ${step.uses}, outside its exact uses allowlist`);
        if (step.uses !== undefined && step.env !== undefined) problems.push(`the publish uses step ${step.uses} carries an env`);
        // The armed refusal is the ONLY step exempt from the repository-code scan, and only while armed:
        // it is pinned byte for byte above. When disarmed there is no exemption, so the new first step
        // (INPUTS_RUN) is scanned like every other.
        const armedRefusal = armed && step === job.steps[0];
        if (step.uses === undefined && !armedRefusal) for (const p of repoCodeProblems(runOf(step))) problems.push(`step "${step.name}" ${p}`);
      }
      if (/secrets|NODE_AUTH_TOKEN|NPM_TOKEN/i.test(JSON.stringify(job.env ?? {}))) problems.push("the publish job env carries a secret or token variable");
      let secretSteps = 0;
      for (const step of job.steps ?? []) {
        if (!/secrets/i.test(JSON.stringify(step))) continue;
        secretSteps += 1;
        const { NODE_AUTH_TOKEN: _token, ...otherEnv } = step.env ?? {};
        const allowed =
          step.uses === undefined &&
          /"\$npm" stage (list|publish)\b/.test(runOf(step)) &&
          step.env?.NODE_AUTH_TOKEN === STAGE_SECRET &&
          !/secrets/i.test(JSON.stringify({ ...step, env: otherEnv }));
        if (!allowed) problems.push(`step "${step.name}" reads a secret outside NODE_AUTH_TOKEN of an npm stage step`);
      }
      if (secretSteps !== 2) problems.push(`the stage-only secret is read in ${secretSteps} steps, expected exactly 2`);
      if (JSON.stringify(job.concurrency) !== '{"group":"release-publish","cancel-in-progress":false}')
        problems.push("the publish job lacks a non-cancellable concurrency group");
    } else {
      if (job.environment !== undefined) problems.push(`job ${name} names an environment`);
      if (/\bsecrets\b/i.test(text)) problems.push(`job ${name} reads a secret`);
      if (/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN/i.test(text)) problems.push(`job ${name} carries an npm token variable`);
      if (/\bnpm stage publish\b/.test(text)) problems.push(`job ${name} runs npm stage publish`);
    }
    if ("continue-on-error" in job) problems.push(`job ${name} has continue-on-error`);
    for (const step of job.steps ?? []) {
      if ("continue-on-error" in step) problems.push(`step "${step.name}" has continue-on-error`);
      if (runOf(step).includes("${{")) problems.push(`step "${step.name}" interpolates an expression into run:`);
    }
    if (/\b(always|cancelled|failure)\s*\(/.test(text)) problems.push(`job ${name} uses a status-function condition`);
    if (job.uses !== undefined) problems.push(`job ${name} is a reusable-workflow call (uses:); the design has none`);
    for (const step of job.steps ?? []) {
      if (step.run !== undefined && step.shell !== "bash") problems.push(`step "${step.name}" has no shell: bash (pipefail)`);
      if (step.uses && !pinned(step.uses)) problems.push(`${step.uses} is not pinned to a SHA`);
    }
  }

  // OCORE-40: the pack-only candidate job at the gate's proven SHA. Its twelve steps are pinned
  // whole (uses/with, or the exact run text, env and id), so a softened command (`|| true`), a
  // removed re-proof step or a replaced prepare run goes red rather than passing on a substring.
  const candidateJob = doc.jobs.candidate;
  if (candidateJob === undefined) problems.push("there is no candidate job");
  else {
    const cJobs: Step[] = candidateJob.steps ?? [];
    if (Object.keys(candidateJob).sort().join() !== CANDIDATE_KEYS.slice().sort().join())
      problems.push(`the candidate job keys [${Object.keys(candidateJob)}] are not exactly [${CANDIDATE_KEYS}]`);
    if (candidateJob.if !== CANDIDATE_IF)
      problems.push(`the candidate job is not gated on exactly the candidate mode (if: ${JSON.stringify(candidateJob.if)})`);
    if ([candidateJob.needs].flat().slice().sort().join() !== "gate") problems.push("the candidate job does not need exactly the gate");
    if (canon(candidateJob.permissions) !== canon({ contents: "read", "id-token": "write", attestations: "write" }))
      problems.push("the candidate job permissions are not exactly contents: read, id-token: write and attestations: write");
    if (candidateJob["timeout-minutes"] !== 20) problems.push("the candidate job timeout is not exactly 20 minutes");
    const cRuns = cJobs.map(runOf);
    // Run texts keep their real newlines; JSON.stringify would turn a line start into `\n`, where
    // `\b` before the next word fails. Test both, so a call at the start of a line is still seen.
    const cText = [JSON.stringify(candidateJob), ...cRuns].join("\n");
    if (/registry\.npmjs\.org|NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN|\bsecrets\b|environment/i.test(cText))
      problems.push("the candidate job names a registry, a token, a secret or an environment");
    // Any publisher, not just npm: the job installs bun, so `bun publish` must be caught too.
    // A command, not a word inside a path: `npm stage publish` matches, `assert-npm-stage.mjs` does not.
    if (/\b(?:npm|bun|yarn|pnpm|npx|bunx)\b\s+(?:run\s+)?(?:publish|stage)\b/i.test(cText)) problems.push("the candidate job runs a stage or publish command");
    if (cJobs.some((step) => step.if !== undefined)) problems.push("a candidate step has an if:");
    problems.push(...pinSteps("candidate", cJobs, CANDIDATE_BODY));
    const uploads = cJobs.filter((step) => /actions\/upload-artifact@/.test(String(step.uses ?? "")));
    if (uploads.length !== 2) problems.push(`the candidate job has ${uploads.length} upload-artifact steps, expected exactly 2`);
  }

  // gate and package (OCORE-17).
  const gate: Step[] = doc.jobs.gate?.steps ?? [];
  const pack: Step[] = doc.jobs.package?.steps ?? [];
  const resolveStep = gate[0];
  const resolveRun = runOf(resolveStep);
  // OCORE-42 (N1): the resolver's whole run text, its id, its key set and its env are pinned
  // exactly. A deleted `exit 1`, a swapped `release)`/`candidate)` label or an appended
  // `echo mode=...` is a byte change, so it cannot stay green on a substring.
  if (Object.keys(resolveStep ?? {}).sort().join() !== ["env", "id", "name", "run", "shell"].join())
    problems.push(`the gate's resolve step keys [${Object.keys(resolveStep ?? {})}] are not exactly [name, id, shell, env, run]`);
  if (resolveStep?.id !== "resolve") problems.push("the main refusal is not the first gate step: the resolve step's id is not resolve");
  if (canon(resolveStep?.env) !== canon(RESOLVE_ENV)) problems.push("the gate's resolve step env is not exactly the pinned REF, SHA, MODE and VERSION");
  if (resolveRun !== RESOLVE_RUN) problems.push("the gate's mode/ref/version resolver is not byte for byte its pinned text");
  if (doc.jobs.gate?.outputs?.mode !== "${{ steps.resolve.outputs.mode }}") problems.push("the gate does not export mode from the resolver");
  if (doc.jobs.gate?.outputs?.proven_sha !== "${{ steps.resolve.outputs.proven_sha }}") problems.push("the gate does not export proven_sha from the resolver");
  if (doc.jobs.package?.needs !== "gate") problems.push("the package job does not need exactly the gate");
  if ([doc.jobs["next-step"]?.needs].flat().slice().sort().join() !== "gate,publish") problems.push("the next-step job does not need exactly gate and publish");
  if (!isCheckout(gate[1])) problems.push("gate does not check out directly after the main refusal");
  // OCORE-43 (N1): the which-run proof step is pinned whole, gate, env and text. With the dead
  // GITHUB_OUTPUT grep gone, an empty proof would otherwise leave the step green.
  if (gate.length !== 4) problems.push(`the gate job has ${gate.length} steps, expected exactly 4`);
  const whichRunProof = gate[3];
  if (Object.keys(whichRunProof ?? {}).sort().join() !== ["env", "if", "name", "run", "shell"].join())
    problems.push(`the which-run proof step keys [${Object.keys(whichRunProof ?? {})}] are not exactly [name, if, shell, env, run]`);
  if (whichRunProof?.if !== "steps.resolve.outputs.mode == 'release'") problems.push("the which-run proof is not gated on exactly the release mode");
  if (canon(whichRunProof?.env) !== canon(PROOF_ENV)) problems.push("the which-run proof step env is not exactly GH_TOKEN, REPO and SHA");
  if (runOf(whichRunProof) !== PROOF_RUN) problems.push("the which-run proof step is not byte for byte its pinned text (an empty proof must fail the step: no || true, no dropped pipefail)");
  const checkoutAt = pack.findIndex(isCheckout);
  if (checkoutAt !== 0) problems.push("the package job does not start with the checkout");
  const headStep = pack[checkoutAt + 1];
  if (!/git rev-parse HEAD.*= "\$PROVEN"/.test(runOf(headStep)) || headStep?.env?.PROVEN !== PROVEN_EXPR)
    problems.push("HEAD == $PROVEN (the gate's proven_sha) is not directly after the package checkout");
  if (pack[checkoutAt]?.with?.ref !== PROVEN_EXPR) problems.push("the package checkout is not at the gate's proven_sha");
  const packRuns = pack.map(runOf);
  const idx = (needle: string) => packRuns.findIndex((run) => run.includes(needle));
  if (!packRuns.some((run) => run.includes("npm pack --ignore-scripts"))) problems.push("npm pack lacks --ignore-scripts");
  const prepared = idx("prepare-release-manifest.mjs");
  for (const needle of ["check-package.mjs --release", "smoke-packed.mjs"])
    if (!(idx(needle) > prepared && prepared > -1)) problems.push(`${needle} does not come after prepare`);
  if (!(idx("assert-npm-stage.mjs") > -1 && idx("assert-npm-stage.mjs") < idx("bun run build")))
    problems.push("npm stage is not asserted before the build");
  // OCORE-43: the whole job, every step pinned with its exact candidate guard.
  problems.push(...pinSteps("package", pack, PACKAGE_BODY));
  if (!doc.jobs.package?.outputs?.tarball_sha512) problems.push("the package job exports no tarball_sha512");
  if (doc.jobs.package?.outputs?.artifact_id !== "${{ steps.upload.outputs.artifact-id }}") problems.push("the package job does not export artifact_id from the upload step");
  if (!pack.some((step) => step.id === "upload" && /actions\/upload-artifact@/.test(step.uses ?? ""))) problems.push("the package job's upload-artifact step has no id: upload");
  // OCORE-43: release-verify's declaration cross-check names this step; a rename is a red scan.
  if (!pack.some((step) => step.name === CANDIDATE_STAGE_STEP_NAME)) problems.push("the package job has no step named the declaration cross-check's CANDIDATE_STAGE_STEP_NAME");

  // plan (OCORE-24): secret-free; the repository-code decisions and the preflight, before the credential job.
  const plan = doc.jobs.plan;
  if (plan === undefined) problems.push("there is no plan job");
  else {
    if (Object.keys(plan).sort().join() !== PLAN_KEYS.slice().sort().join()) problems.push(`the plan job keys [${Object.keys(plan)}] are not exactly [${PLAN_KEYS}]`);
    if ([plan.needs].flat().slice().sort().join() !== "gate,package") problems.push("the plan job does not need exactly gate and package");
    if (canon(plan.permissions) !== canon({ contents: "read", actions: "read" })) problems.push("the plan job permissions are not exactly contents: read and actions: read");
    if (canon(plan.outputs) !== canon(PLAN_OUTPUTS)) problems.push("the plan job outputs are not exactly version, tag and sha512 from the verify step");
    problems.push(...pinSteps("plan", plan.steps ?? [], PLAN_BODY));
  }

  // publish (OCORE-18, OCORE-24 option B).
  const job = doc.jobs[PUBLISH];
  if (job === undefined) return [...problems, "there is no publish job"];
  // OCORE-45: the staging proof identifies the publish job by this exact display name, so a
  // rename here must be a red scan, not a silently unprovable staging run.
  if (job.name !== PUBLISH_JOB_NAME)
    problems.push(`the publish job's name is ${JSON.stringify(job.name)}, not the staging proof's pinned ${JSON.stringify(PUBLISH_JOB_NAME)}`);
  const steps: Step[] = job.steps ?? [];
  if ([job.needs].flat().slice().sort().join() !== "gate,package,plan") problems.push("the publish job does not need exactly gate, package and plan");
  if (canon(job.env) !== canon(PUBLISH_ENV)) problems.push("the publish job env values are not exactly the pinned expressions");
  if (armed && (steps[0]?.uses !== undefined || runOf(steps[0]) !== REFUSAL_RUN || Object.keys(steps[0] ?? {}).sort().join() !== "name,run,shell"))
    problems.push("the fail-closed refusal is not the publish job's first step");
  const body = steps.slice(armed ? 1 : 0);
  problems.push(...pinSteps("publish", body, PUBLISH_BODY));
  const at = (pred: (s: Step) => boolean) => body.findIndex(pred);
  const download = at((s) => /download-artifact/.test(s.uses ?? ""));
  const verify = at((s) => runOf(s) === VERIFY_RUN);
  const nodetar = at((s) => runOf(s) === NODETAR_RUN);
  const tokenAt = at((s) => /"\$npm" stage list/.test(runOf(s)));
  const publishAt = at((s) => /"\$npm" stage publish "\.\/dl/.test(runOf(s)));
  if (!(download > -1 && download < verify && verify < tokenAt)) problems.push("the artifact sha512 is not verified between download and the token step");
  if (!(nodetar > verify && nodetar < tokenAt)) problems.push("the node-tar parity check is not between the digest check and the token step");
  if (!runOf(body[nodetar]).startsWith(GUARD_RUN)) problems.push("the node-tar parity step does not open with the guard");
  if (publishAt !== body.length - 1 || tokenAt !== body.length - 2) problems.push("the token step and npm stage publish are not the last two steps");
  if (body[tokenAt - 1] === undefined || runOf(body[tokenAt - 1]) !== GUARD_RUN || body[tokenAt - 1]?.env !== undefined) problems.push("the secretless guard step is not directly before the token step");
  if (!runOf(body[tokenAt]).startsWith(GUARD_RUN) || !runOf(body[publishAt]).startsWith(GUARD_RUN)) problems.push("a token step does not open with the guard");
  if (!/--provenance --access public --ignore-scripts --tag "\$TAG"/.test(runOf(body[publishAt]))) problems.push("npm stage publish lacks its flags");
  const stageCount = steps.map(runOf).join("\n").match(/\bstage publish "\.\/dl/g)?.length ?? 0;
  if (stageCount !== 1) problems.push(`npm stage publish appears ${stageCount} times in the publish job's run text, expected exactly 1`);
  for (const step of steps) if (step.if !== undefined) problems.push("a publish step has an if:");
  return problems;
}

/** N4c (OCORE-20a): the ci.yml step that refuses a committed .npmrc, byte for byte. */
export const NPMRC_STEP_RUN =
  'found="$(find . -path ./.git -prune -o -iname \'.npmrc\' -print)"\nif [ -n "$found" ]; then\n  echo "::error::a committed .npmrc is refused (it can redirect the release registry or token): $(printf \'%s\' "$found" | tr \'\\n\' \' \')"\n  exit 1\nfi\necho "no .npmrc in the tree"\n';

/**
 * The structural scan over ci.yml. prove-run requires a successful ci.yml run at the SHA, so the
 * .npmrc step is the effective N4c gate and must not be disableable: a step key, a job key or a
 * workflow-level env or defaults that could skip, soften or redirect it is a problem.
 */
export function ciWorkflowProblems(source: string): string[] {
  const problems: string[] = yamlKeyProblems(source);
  const doc = Bun.YAML.parse(source) as any;
  if (doc.env !== undefined) problems.push("ci.yml has a workflow-level env");
  if (doc.defaults !== undefined) problems.push("ci.yml has workflow-level defaults");
  const job = doc.jobs?.["source-gates"];
  if (job === undefined) return [...problems, "ci.yml has no source-gates job"];
  for (const key of ["if", "continue-on-error", "env", "defaults", "container", "services"])
    if (job[key] !== undefined) problems.push(`source-gates has ${key}`);
  if (job["runs-on"] !== "ubuntu-latest") problems.push("source-gates does not run on exactly ubuntu-latest");
  const steps: Step[] = job.steps ?? [];
  if (!isCheckout(steps[0]) || Object.keys(steps[0] ?? {}).sort().join() !== "uses,with") problems.push("source-gates does not start with a bare checkout");
  const step = steps[1];
  if (step === undefined || Object.keys(step).sort().join() !== "name,run,shell") problems.push("the .npmrc step is not directly after the checkout with exactly the keys name, shell, run");
  if (step?.shell !== "bash") problems.push("the .npmrc step shell is not bash");
  if (runOf(step) !== NPMRC_STEP_RUN) problems.push("the .npmrc step run text is not byte for byte its pinned text");
  return problems;
}
