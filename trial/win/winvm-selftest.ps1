# Measurement only, never merges. Prepares two temporary profiles and runs selftest.ps1 in the desktop, directly and as a task.
param([string]$Arch)
$ErrorActionPreference = 'Continue'
$src = Join-Path $PSScriptRoot 'winvm'
$me = Get-Process -Id $PID
"R|D|session=$($me.SessionId) interactive=$([Environment]::UserInteractive) user=$env:USERNAME explorer=$((Get-Process explorer -ErrorAction SilentlyContinue).SessionId -join ',')"
$pwsh = (Get-Command pwsh).Source
$real = @{ profile = $env:USERPROFILE; appdata = $env:APPDATA }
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
  if ($set -eq 'ascii') {
    Start-Process cmd.exe -ArgumentList "/c $command" -Wait
  } else {
    # The scheduled-task way, with the environment written into the file the task starts.
    "@echo off`r`nchcp 65001 >nul`r`nset `"USERPROFILE=$env:USERPROFILE`"`r`nset `"APPDATA=$env:APPDATA`"`r`n$command" | ForEach-Object { [IO.File]::WriteAllText("$trial\task.cmd", $_, (New-Object Text.UTF8Encoding $false)) }
    schtasks /Create /TN opumtrial /TR "$trial\task.cmd" /SC ONCE /ST 23:59 /IT /F 2>&1 | ForEach-Object { "R|T|$_" }
    schtasks /Run /TN opumtrial 2>&1 | ForEach-Object { "R|T|$_" }
    $log = "$trial\results\$set.log"
    $end = (Get-Date).AddMinutes(7)
    while ((Get-Date) -lt $end -and -not (Select-String -Path $log -Pattern '^END ' -Quiet -ErrorAction SilentlyContinue)) { Start-Sleep 5 }
    schtasks /Query /TN opumtrial /V /FO LIST 2>&1 | Select-String 'Status|Last Result|Logon Mode' | ForEach-Object { "R|T|$_" }
  }
  Get-Content "$trial\results\$set.log" -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "R|S|$_" }
  Get-ChildItem "$trial\results" -Filter '*-install-end.txt' -ErrorAction SilentlyContinue | ForEach-Object { $f = $_.BaseName; Get-Content $_.FullName -Encoding UTF8 | Where-Object { $_ } | ForEach-Object { "R|O|$f|$_" } }
  Get-ChildItem "$trial\results" -Filter '*-at-fail.txt' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike '*control*' } | ForEach-Object { $f = $_.BaseName; Get-Content $_.FullName -Encoding UTF8 | Where-Object { $_ } | Select-Object -Last 12 | ForEach-Object { "R|X|$f|$_" } }
  $env:USERPROFILE = $real.profile; $env:APPDATA = $real.appdata
}
