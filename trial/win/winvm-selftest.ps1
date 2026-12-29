# Measurement only, never merges. Prepares two temporary profiles and runs selftest.ps1 in the desktop, directly and as a task.
param([string]$Arch)
$ErrorActionPreference = 'Continue'
$src = Join-Path $PSScriptRoot 'winvm'
$me = Get-Process -Id $PID
"R|D|session=$($me.SessionId) interactive=$([Environment]::UserInteractive) user=$env:USERNAME explorer=$((Get-Process explorer -ErrorAction SilentlyContinue).SessionId -join ',')"
$pwsh = (Get-Command pwsh).Source
$real = @{ profile = $env:USERPROFILE; appdata = $env:APPDATA }
# The scheduled-task way of starting it in the desktop, as on the VM.
$t = 'C:\trial-task'
New-Item -ItemType Directory -Force -Path $t | Out-Null
[IO.File]::WriteAllText("$t\probe.ps1", @"
. '$src\drive.ps1'
Start-Log '$t' 'task'
try { Open-Window `"`$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`" 'task'; Send-Line `"Write-Host ('BY' + 'TASK')`"; [void](Wait-Screen 'BYTASK' 30 'keys from a task'); Close-Window } catch { Write-Result "FAIL `$(`$_.Exception.Message)" }
Write-Result 'END'
"@)
[IO.File]::WriteAllText("$t\task.cmd", "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File $t\probe.ps1 > $t\task.out 2>&1`r`n")
schtasks /Create /TN opumtrial /TR "$t\task.cmd" /SC ONCE /ST 23:59 /IT /F 2>&1 | ForEach-Object { "R|T|$_" }
schtasks /Run /TN opumtrial 2>&1 | ForEach-Object { "R|T|$_" }
$end = (Get-Date).AddSeconds(150)
while ((Get-Date) -lt $end -and -not (Select-String -Path "$t\task.log" -Pattern '^END' -Quiet -ErrorAction SilentlyContinue)) { Start-Sleep 3 }
Get-Content "$t\task.log", "$t\task.out" -ErrorAction SilentlyContinue | ForEach-Object { "R|T|$_" }
schtasks /Query /TN opumtrial /V /FO LIST 2>&1 | Select-String 'Status|Last Result|Run As' | ForEach-Object { "R|T|$_" }

foreach ($set in 'ascii', 'nonascii') {
  $name = if ($set -eq 'ascii') { 'plain' } else { 'Jos' + [char]0xE9 }
  $trial = "C:\trial-$set"
  $env:USERPROFILE = "$trial\$name"; $env:APPDATA = "$trial\$name\AppData\Roaming"
  New-Item -ItemType Directory -Force -Path $env:APPDATA | Out-Null
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$src\prep.ps1" -Trial $trial -Ci 2>&1 | ForEach-Object { "R|P|$set|$_" }
  # The Core under test: published 1.0.2 repacked under the number install.ps1 accepts.
  $pack = "$trial\pack"; New-Item -ItemType Directory -Force -Path $pack | Out-Null
  Push-Location $pack
  npm pack '@opum-ai/core@1.0.2' --silent | Out-Null
  tar -xf opum-ai-core-1.0.2.tgz
  $m = Get-Content package\package.json -Raw
  [IO.File]::WriteAllText("$pack\package\package.json", ($m -replace '"version": "1.0.2"', '"version": "1.0.3"'))
  Set-Location package; npm pack --ignore-scripts --silent | Out-Null
  Copy-Item opum-ai-core-1.0.3.tgz "$trial\core.tgz"; Pop-Location
  Copy-Item "$src\install.ps1.under-test" "$trial\install.ps1"
  $command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$src\selftest.ps1`" -Trial $trial -Pwsh `"$pwsh`" -Set $set"
  $p = Start-Process -PassThru cmd.exe -ArgumentList "/c $command > $trial\direct.out 2>&1"
  if (-not $p.WaitForExit(420000)) { "R|E|$set|selftest still running after 7 minutes" }
  Get-Content "$trial\direct.out" -ErrorAction SilentlyContinue | Select-Object -First 20 | ForEach-Object { "R|E|$set|$_" }
  Get-Content "$trial\results\$set.log" -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "R|S|$_" }
  Get-ChildItem "$trial\results" -Filter '*-install-end.txt' -ErrorAction SilentlyContinue | ForEach-Object { $f = $_.BaseName; Get-Content $_.FullName -Encoding UTF8 | Where-Object { $_ } | ForEach-Object { "R|O|$f|$_" } }
  Get-ChildItem "$trial\results" -Filter '*-at-fail.txt' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike '*control*' } | ForEach-Object { $f = $_.BaseName; Get-Content $_.FullName -Encoding UTF8 | Where-Object { $_ } | Select-Object -Last 12 | ForEach-Object { "R|X|$f|$_" } }
  $env:USERPROFILE = $real.profile; $env:APPDATA = $real.appdata
}

