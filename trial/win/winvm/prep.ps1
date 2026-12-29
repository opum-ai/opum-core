# As the test user: Node 22 and PowerShell 7 into the user's own folder, then both agents. Changes nothing outside the profile.
param([string]$Trial = 'C:\Users\Public\opum-trial', [switch]$Ci)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $Ci -and $env:USERNAME -notlike 'optest' -and $env:USERNAME -notlike 'Jos*') { throw "not a test user: $env:USERNAME" }
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$work = Join-Path $env:USERPROFILE 'trial-downloads'
New-Item -ItemType Directory -Force -Path $work | Out-Null
$dist = 'https://nodejs.org/dist/latest-v22.x'
$sums = (Invoke-WebRequest -UseBasicParsing "$dist/SHASUMS256.txt").Content
$m = [regex]::Match("$sums", "(?m)^([0-9a-f]{64})\s+(node-v[\d.]+-win-$arch\.zip)")
if (-not $m.Success) { throw 'no win zip in SHASUMS256.txt' }
$zip = Join-Path $work $m.Groups[2].Value
Invoke-WebRequest -UseBasicParsing "$dist/$($m.Groups[2].Value)" -OutFile $zip
$got = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLower()
if ($got -ne $m.Groups[1].Value) { throw "Node zip SHA-256 $got, published $($m.Groups[1].Value)" }
"node zip $($m.Groups[2].Value) sha256 ok $got"
$node = Join-Path $env:USERPROFILE 'node22'
if (Test-Path $node) { throw "$node exists already" }
Expand-Archive -LiteralPath $zip -DestinationPath $work -Force
Move-Item -LiteralPath (Join-Path $work ([IO.Path]::GetFileNameWithoutExtension($zip))) -Destination $node

# PowerShell 7 as a zip, only if the owner put it (with its published hash file) in the trial folder.
$psZip = Get-ChildItem -LiteralPath $Trial -Filter "PowerShell-*-win-$arch.zip" -ErrorAction SilentlyContinue | Select-Object -First 1
if ($psZip) {
  $want = (Get-Content -LiteralPath "$($psZip.FullName).sha256" -Raw).Trim().Split()[0].ToLower()
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $psZip.FullName).Hash.ToLower() -ne $want) { throw 'PowerShell zip hash differs' }
  Expand-Archive -LiteralPath $psZip.FullName -DestinationPath (Join-Path $env:USERPROFILE 'pwsh') -Force
  'pwsh unpacked'
}

# A machine-wide npm setting would win over the user's own folder. Taken off this process only, and said.
Get-ChildItem Env: | Where-Object { $_.Name -like 'npm_config_*' } | ForEach-Object { "ignoring $($_.Name)=$($_.Value)"; Remove-Item "Env:$($_.Name)" }
$env:Path = "$node;$env:Path"
$npm = Join-Path $node 'npm.cmd'
# The zip of Node keeps global packages beside node.exe. Set the usual Windows folder, in this user's .npmrc only.
& $npm config set prefix (Join-Path $env:APPDATA 'npm')
$folder = "$(& $npm prefix -g)".Trim()
"npm=$npm version=$(& $npm --version) global=$folder"
if ($folder -ne (Join-Path $env:APPDATA 'npm')) { throw "npm's global folder is not this user's AppData\Roaming\npm" }
& $npm install -g --no-audit --no-fund --allow-scripts=@anthropic-ai/claude-code '@anthropic-ai/claude-code@2.1.358' '@openai/codex@0.180.0'
if ($LASTEXITCODE) { throw 'installing the agents failed' }
"claude $(& (Join-Path $folder 'claude.cmd') --version)"
"codex $(& (Join-Path $folder 'codex.cmd') --version)"
'PREP DONE'
