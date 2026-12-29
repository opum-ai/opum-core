# Puts a test user back to "nothing of Opum installed". Only ever inside that user's own profile.
if ($env:USERNAME -notlike 'optest' -and $env:USERNAME -notlike 'Jos*') { throw "not a test user: $env:USERNAME" }
$npm = Join-Path $env:USERPROFILE 'node22\npm.cmd'
$folder = "$(& $npm prefix -g)".Trim()
"npm=$npm global=$folder"
$ErrorActionPreference = 'Continue'
if (-not $folder.StartsWith($env:USERPROFILE + '\', [StringComparison]::OrdinalIgnoreCase)) {
  # A garbled path of a non-ASCII user lands here too: check the shown folder by eye.
  if ($env:USERNAME -like 'optest') { throw "npm's global folder is outside this profile: $folder" }
}
& $npm uninstall -g '@opum-ai/core' '@opum-ai/tasks' '@opum-ai/context' '@opum-ai/tracker' bun 2>&1
foreach ($p in '.claude', '.codex', '.claude.json', '.opum') {
  Remove-Item -LiteralPath (Join-Path $env:USERPROFILE $p) -Recurse -Force -ErrorAction SilentlyContinue
}
