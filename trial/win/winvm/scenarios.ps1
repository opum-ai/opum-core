# The trial runs. Run as the signed-in test user:  powershell -ExecutionPolicy Bypass -File scenarios.ps1 -Set main
param([ValidateSet('main', 'nonascii')][string]$Set = 'main', [string]$Trial = 'C:\Users\Public\opum-trial', [string]$Pwsh = '')
. (Join-Path $PSScriptRoot 'drive.ps1')
if ($env:USERNAME -eq $null -or $env:USERNAME -notlike $(if ($Set -eq 'main') { 'optest' } else { 'Jos*' })) { throw "wrong user for set $Set : $env:USERNAME" }
$out = Join-Path $Trial "results\$env:USERNAME"
Start-Log $out $Set

# A machine-wide npm setting would win over the user's own folder. Taken off this process only, and said.
Get-ChildItem Env: | Where-Object { $_.Name -like 'npm_config_*' } | ForEach-Object { Write-Result "IGNORED $($_.Name)=$($_.Value)"; Remove-Item "Env:$($_.Name)" }
$node = Join-Path $env:USERPROFILE 'node22'
$npmGlobal = Join-Path $env:APPDATA 'npm'
# Node 22 of this user only; any Node of the machine is taken off this process's Path.
$rest = $env:Path -split ';' | Where-Object { $_ -and -not (Test-Path (Join-Path $_ 'node.exe')) -and $_ -ne $npmGlobal }
$env:Path = @($node, $npmGlobal) + $rest -join ';'
$ps51 = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
if (-not $Pwsh) { $Pwsh = Join-Path $env:USERPROFILE 'pwsh\pwsh.exe' }

# The local registry and script server, on a port of its own per user.
$port = if ($Set -eq 'main') { 4873 } else { 4874 }
$server = Start-Process -PassThru -WindowStyle Hidden -FilePath (Join-Path $node 'node.exe') -ArgumentList "`"$PSScriptRoot\registry.mjs`" `"$Trial`" $port"
$env:npm_config_registry = "http://127.0.0.1:$port/"
$install = "irm http://127.0.0.1:$port/install.ps1 | iex"

$qTasks = 'Install Opum Tasks, a task tracker in your repository\? \[Y/n\]'
$qContext = 'Install Opum Context, your documents for people and agents\? \[Y/n\]'
$qTracker = 'Install Opum Tracker, a local page that shows your tasks\? \[Y/n\]'
$qBun = 'Install (a newer )?Bun from npm now\? \[Y/n\]'
$qSkills = 'Numbers with commas, "all", or Enter for none:'

function Reset-User { & (Join-Path $PSScriptRoot 'reset.ps1') | ForEach-Object { Write-Result "RESET $_" } }

function Test-Start([string]$shell, [string]$name) {
  Open-Window $shell $name
  Send-Line $install
  [void](Wait-Screen ([regex]::Escape("Its global folder is $npmGlobal\node_modules")) 120 'names the global folder, letters intact')
  [void](Wait-Screen 'Opum setup' 240 'setup started')
}

# Every question answered by typed text, with one wrong answer on the way.
function Invoke-Typed([string]$shell, [string]$name) {
  Test-Start $shell $name
  if (Wait-Screen $qTasks 120 'asks Tasks') { Send-Line 'y' }
  if (Wait-Screen $qContext 60 'asks Context') { Send-Line 'maybe'; [void](Wait-Screen 'Please answer y or n\.' 30 'refuses a wrong answer'); Send-Line 'y' }
  if (Wait-Screen $qTracker 60 'asks Tracker') { Send-Line 'y' }
  if (Wait-Screen $qBun 60 'asks Bun') { Send-Line 'y' }
  if (Wait-Screen $qSkills 90 'asks skills') { Send-Line 'test-skills' }
  [void](Wait-Screen 'Done\.' 600 'finished')
  Assert-Screen 'Not installed|is not recognized|Terminate batch job' $false 'no failure text'
  Test-StillOpen '0'
  Close-Window
}
function Invoke-Again([string]$shell, [string]$name) {
  Test-Start $shell $name
  [void](Wait-Screen 'Opum Tasks \S+ is already installed\.' 120 'knows Tasks is there')
  if (Wait-Screen $qSkills 90 'asks only skills') { Send-Line '' }
  [void](Wait-Screen 'Done\. Nothing had to be changed\.' 120 'changes nothing')
  Assert-Screen 'Install Opum (Tasks|Context|Tracker),' $false 'asks no product again'
  Test-StillOpen '0'
  Close-Window
}
# Enter at every question takes the default.
function Invoke-Defaults([string]$shell, [string]$name) {
  Test-Start $shell $name
  foreach ($q in $qTasks, $qContext, $qTracker, $qBun, $qSkills) { if (Wait-Screen $q 180 "asks /$($q.Substring(0, 20))") { Send-Line '' } }
  [void](Wait-Screen 'Installed: [^\n]*Tasks[^\n]*Context[^\n]*Tracker' 600 'all three installed')
  Test-StillOpen '0'
  Close-Window
}
function Invoke-CtrlCQuestion([string]$shell, [string]$name) {
  Test-Start $shell $name
  if (Wait-Screen $qTasks 120 'asks Tasks') { Send-CtrlC }
  [void](Wait-Screen 'Stopped\. Opum Core \S+ is installed\. Nothing else was changed\.' 30 'says it stopped')
  Assert-Screen 'Installing Opum (Tasks|Context)' $false 'installed no product'
  Test-StillOpen '130'
  Close-Window
}
function Invoke-CtrlCInstall([string]$shell, [string]$name) {
  Test-Start $shell $name
  foreach ($q in $qTasks, $qContext, $qTracker, $qBun, $qSkills) { if (Wait-Screen $q 180 "asks /$($q.Substring(0, 20))") { Send-Line '' } }
  if (Wait-Screen 'Installing Opum Tasks \.\.\.' 60 'install began') { Send-CtrlC }
  [void](Wait-Screen 'Stopped\.\s+Installed: Opum Core' 60 'says what is installed')
  [void](Wait-Screen 'To go on, run: opum setup' 30 'says how to go on')
  Test-StillOpen '130'
  Start-Sleep -Seconds 10
  $left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'npm-cli|opum' -and $_.CommandLine -notmatch 'registry\.mjs' })
  if ($left.Count) { $script:Fails++; Write-Result "FAIL $name $($left.Count) install programs left running" } else { Write-Result "PASS $name no install program left" }
  Close-Window
}

function Invoke-Run([scriptblock]$block) {
  try { & $block } catch { $script:Fails++; Write-Result "FAIL $($_.Exception.Message)" }
}
try {
  if ($Set -eq 'main') {
    Invoke-Run { Reset-User; Invoke-Typed $ps51 'R1-ps51-typed' }
    Invoke-Run { Invoke-Again $Pwsh 'R2-ps7-again' }
    Invoke-Run { Reset-User; Invoke-CtrlCQuestion $ps51 'R3-ps51-ctrlc-question' }
    Invoke-Run { Reset-User; Invoke-CtrlCQuestion $Pwsh 'R4-ps7-ctrlc-question' }
    Invoke-Run { Reset-User; Invoke-Defaults $Pwsh 'R5-ps7-defaults' }
    Invoke-Run { Reset-User; Invoke-CtrlCInstall $ps51 'R6-ps51-ctrlc-install' }
  } else {
    Invoke-Run { Reset-User; Invoke-Typed $ps51 'N1-ps51-nonascii' }
    Invoke-Run { Reset-User; Invoke-Defaults $Pwsh 'N2-ps7-nonascii' }
  }
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Write-Result "END fails=$($script:Fails) $(Get-Date -Format o)"
}
