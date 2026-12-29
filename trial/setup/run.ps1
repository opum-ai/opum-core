# Measurement only, never merges. A console window is closed while npm installs a product; then the same command again.
param([string]$Results, [string]$Set, [string]$CoreTgz)
. (Join-Path $PSScriptRoot '..\keys\drive.ps1')
Start-Log $Results $Set
[void][Win]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
[Win]::Catch()
$root = Join-Path $env:RUNNER_TEMP "s-$Set"
$serve = Join-Path $root 'serve'
New-Item -ItemType Directory -Force $serve | Out-Null
$port = 4873
$server = Start-Process -PassThru -NoNewWindow -FilePath (Get-Command node).Source -ArgumentList "`"$PSScriptRoot\registry.mjs`" $port `"$serve`"" -RedirectStandardOutput (Join-Path $Results "$Set-registry.log")
Start-Sleep -Seconds 2
$basePath = $env:Path
$npmcmd = (Get-Command npm.cmd).Source

# Runs node with no console at all: this script has let go of its own to read the window under test.
# Each argument is passed as it is, so that nothing is quoted by hand.
function Invoke-Quiet([string[]]$arguments) {
  $start = New-Object Diagnostics.ProcessStartInfo (Get-Command node).Source
  foreach ($a in $arguments) { $start.ArgumentList.Add($a) }
  $start.UseShellExecute = $false; $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true; $start.RedirectStandardInput = $true
  $start.WorkingDirectory = $env:USERPROFILE
  $p = [Diagnostics.Process]::Start($start)
  $p.StandardInput.Close()
  $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(240000)) { $p.Kill($true); return @{ Code = 'timeout'; Text = '' } }
  return @{ Code = $p.ExitCode; Text = ($out.Result + $err.Result).Trim() }
}
$npmCli = Join-Path (Split-Path $npmcmd) 'node_modules\npm\bin\npm-cli.js'
function Invoke-Npm([string[]]$arguments) { Invoke-Quiet (@($npmCli) + $arguments) }
function Invoke-Opum([string[]]$arguments) { Invoke-Quiet (@(Join-Path $script:Prefix 'node_modules\@opum-ai\core\bin\opum.cjs') + $arguments) }
function Install-Or-Stop([string]$what, [string[]]$arguments) {
  $run = Invoke-Npm $arguments
  Write-Result "$what install exit $($run.Code): $($arguments -join ' ')"
  if ($run.Code -ne 0) { Write-Result "$($run.Text)"; throw "the $what install failed" }
}
# A fresh prefix and cache for one scenario; the window inherits them.
function New-Place([string]$name) {
  $script:Prefix = Join-Path $root "$name\prefix"
  New-Item -ItemType Directory -Force $script:Prefix, (Join-Path $root "$name\cache") | Out-Null
  Set-Content (Join-Path $root "$name\npmrc") ''
  $env:npm_config_prefix = $script:Prefix
  $env:npm_config_cache = Join-Path $root "$name\cache"
  $env:npm_config_userconfig = Join-Path $root "$name\npmrc"
  $env:npm_config_registry = "http://127.0.0.1:$port/"
  $env:npm_config_update_notifier = 'false'
  $env:Path = "$script:Prefix;$basePath"
  $global = (Invoke-Npm @('prefix', '-g')).Text
  Write-Result "NPM $npmcmd global=$global"
  if ($global -ne $script:Prefix) { throw "npm's global folder is not the trial's own: $global" }
}
function Set-Hold([string]$rule) {
  Remove-Item (Join-Path $serve 'held-*') -ErrorAction SilentlyContinue
  Set-Content (Join-Path $serve 'hold.txt') $rule
}
function Wait-Held([string]$pattern, [int]$seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $found = @(Get-ChildItem $serve -Filter 'held-*' | Where-Object { $_.Name -match $pattern })
    if ($found.Count) { Write-Result "PASS download held: $($found[0].Name) $(Get-Content $found[0].FullName)"; return $true }
    Start-Sleep -Milliseconds 200
  }
  $script:Fails++; Write-Result "FAIL no held download for /$pattern/"; return $false
}
function Get-Ours { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'node.exe', 'cmd.exe', 'opum-tasks.exe', 'opum-context.exe' -and $_.CommandLine -match 'npm-cli|npm\.cmd|opum' -and $_.CommandLine -notmatch 'registry\.mjs' }) }
function Note-Processes([string]$when) {
  $ours = Get-Ours
  Write-Result "PROCESSES $when count=$($ours.Count)"
  foreach ($p in $ours) { $line = "$($p.CommandLine)"; Write-Result "  PROC pid=$($p.ProcessId) parent=$($p.ParentProcessId) $($p.Name) $($line.Substring(0, [Math]::Min(150, $line.Length)))" }
}
function Get-Size([string]$folder) { [long](Get-ChildItem -LiteralPath $folder -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum }
function Note-Disk([string]$when) {
  $scope = Join-Path $script:Prefix 'node_modules\@opum-ai'
  Write-Result "DISK $when scope: $((Get-ChildItem -LiteralPath $scope -Force -ErrorAction SilentlyContinue).Name -join ' ')"
  Write-Result "  shims: $((Get-ChildItem -LiteralPath $script:Prefix -File -Force -ErrorAction SilentlyContinue).Name -join ' ')"
  foreach ($product in 'tasks', 'context') {
    foreach ($folder in @(Get-ChildItem -LiteralPath $scope -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match "^\.?$product(-|$)" })) {
      $manifest = try { (Get-Content -Raw (Join-Path $folder.FullName 'package.json') | ConvertFrom-Json).version } catch { 'none' }
      $entry = Test-Path (Join-Path $folder.FullName "bin\opum-$product.cjs")
      $nested = Join-Path $folder.FullName "node_modules\@opum-ai"
      $platform = @(Get-ChildItem -LiteralPath $nested -Force -ErrorAction SilentlyContinue | ForEach-Object {
          $v = try { (Get-Content -Raw (Join-Path $_.FullName 'package.json') | ConvertFrom-Json).version } catch { 'none' }
          "$($_.Name):package.json=$v,bytes=$(Get-Size $_.FullName)" }) -join ' '
      Write-Result "  $($folder.Name): package.json=$manifest entry=$entry platform=[$platform]"
    }
  }
}
# What the person would find out: opum list, and whether each product really starts.
function Note-Truth([string]$when) {
  foreach ($arguments in @('list'), @('tasks', '--version'), @('context', '--version')) {
    $run = Invoke-Opum $arguments
    $out = $run.Text -replace '\s*\r?\n\s*', ' | '
    Write-Result "TRUTH $when opum $($arguments -join ' ') -> exit $($run.Code) : $($out.Substring(0, [Math]::Min(300, $out.Length)))"
  }
}
function Note-Screen([string]$what) {
  Write-Result "SCREEN $($script:W.Name) $what"
  "$(Read-Screen)" -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 30 | ForEach-Object { Write-Result "  | $($_.TrimEnd())" }
}
function Send-Command([string]$command) { Send-Line "$command; Write-Host ('EX' + 'IT=' + `$LASTEXITCODE + '.')" }
# Answers every yes/no question as it comes (yes for Tasks and Context, no for the rest) until the command ends,
# or until $until is on the screen.
function Answer-Questions([string]$until, [int]$seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $text = "$(Read-Screen)"
    if ($text.Length -gt $script:W.Mark) {
      $rest = $text.Substring($script:W.Mark)
      $q = [regex]::Match($rest, '[^\r\n]*\? \[Y/n\]|[^\r\n]*Enter for none:')
      $u = [regex]::Match($rest, $until)
      if ($q.Success -and (-not $u.Success -or $q.Index -lt $u.Index)) {
        $answer = if ($q.Value -match 'Enter for none') { '' } elseif ($q.Value -match 'Opum (Tasks|Context),') { 'y' } else { 'n' }
        Write-Result "ASKED $($q.Value.Trim()) answered=$answer"
        $script:Asked += $q.Value.Trim()
        $script:W.Mark += $q.Index + $q.Length
        Send-Line $answer
        continue
      }
      if ($u.Success) { $script:W.Mark += $u.Index + $u.Length; Write-Result "PASS $($script:W.Name) reached /$until/"; return $true }
    }
    Start-Sleep -Milliseconds 300
  }
  $script:Fails++; Write-Result "FAIL $($script:W.Name) never reached /$until/"; return $false
}
function Assert-That([bool]$good, [string]$what) {
  if ($good) { Write-Result "PASS $what" } else { $script:Fails++; Write-Result "FAIL $what" }
}
function Test-Starts([string]$product) { (Invoke-Opum @($product, '--version')).Code -eq 0 }
# What must hold after one run again: every chosen product starts, `opum list` shows a version only for a
# product that starts, the command ended with 0, and no question came twice.
function Assert-Repaired([string]$name) {
  $list = (Invoke-Opum @('list')).Text
  foreach ($product in 'tasks', 'context') {
    $starts = Test-Starts $product
    Assert-That $starts "$name after one run again: $product starts"
    $shown = $list -match "$product \(opum-$product\)\s+\d"
    Assert-That (-not $shown -or $starts) "$name after one run again: opum list shows no version for a $product that does not start"
  }
  $exit = [regex]::Match("$(Read-Screen)", 'EXIT=(\d+)\.')
  Assert-That ($exit.Success -and $exit.Groups[1].Value -eq '0') "$name after one run again: exit code 0 (got '$($exit.Groups[1].Value)')"
  Assert-That (@($script:Asked | Group-Object | Where-Object { $_.Count -gt 1 }).Count -eq 0) "$name after one run again: no question twice ($($script:Asked -join ' / '))"
}
function Close-ByButton {
  [void](Read-Screen)
  Write-Result "CLOSE $($script:W.Name) sent=$([Win]::CloseButton($script:W.Hwnd)) $(Get-Date -Format HH:mm:ss.fff)"
  $from = Get-Date
  foreach ($at in 1, 6, 14) {
    while (((Get-Date) - $from).TotalSeconds -lt $at) { Start-Sleep -Milliseconds 100 }
    Note-Processes "${at}s after the close (window shell alive=$([bool](Get-Process -Id $script:W.Id -ErrorAction SilentlyContinue)))"
  }
}

function Scenario([string]$shell, [string]$name, [string]$hold, [string]$held, [string]$command, [string]$until, [scriptblock]$before) {
  Write-Result "===== $name"
  try {
    New-Place $name
    Set-Hold ''
    Install-Or-Stop 'CORE' @('install', '-g', $CoreTgz, '--ignore-scripts')
    if ($before) { & $before }
    Set-Hold $hold
    Open-Window $shell "$name-first"
    Send-Command $command
    if (Answer-Questions $until 120) { [void](Wait-Held $held 90) }
    Start-Sleep -Seconds 3
    Note-Screen 'before the close'
    Note-Disk 'before the close'
    Close-ByButton
    Note-Disk 'after the close'
    Note-Truth 'after the close'
    # Without this the run again would prove nothing.
    Assert-That (-not ((Test-Starts 'tasks') -and (Test-Starts 'context'))) "$name the close left something that does not start"
    Get-Ours | ForEach-Object { Write-Result "LEFTOVER pid=$($_.ProcessId) stopped by the trial"; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Set-Hold ''
    foreach ($n in 1, 2) {
      Open-Window $shell "$name-again$n"
      $script:Asked = @()
      Send-Command $command
      [void](Answer-Questions 'EXIT=\d+\.' 300)
      Note-Screen "run again $n"
      Note-Disk "after run again $n"
      Note-Truth "after run again $n"
      if ($n -eq 1) { Assert-Repaired $name }
      Close-Window
      # A second time only to record what it does, when one time was not enough.
      if ($n -eq 1 -and (Test-Starts 'tasks') -and (Test-Starts 'context')) { break }
    }
  } catch { $script:Fails++; Write-Result "FAIL $name $($_.Exception.Message)" }
}

Write-Result "AGENTS on PATH: $((Get-Command claude, codex -ErrorAction SilentlyContinue).Source -join ' ')"
function Stall-Scenario([string]$shell, [string]$name) {
  Write-Result "===== $name"
  try {
    New-Place $name
    Install-Or-Stop 'CORE' @('install', '-g', $CoreTgz, '--ignore-scripts')
    Set-Hold '^tasks-win32-x64- 0.6'
    $script:Asked = @()
    Open-Window $shell $name
    Send-Command 'opum setup'
    [void](Answer-Questions 'EXIT=\d+\.' 420)
    Note-Screen 'finished with a stopped download'
    Note-Disk 'finished with a stopped download'
    Note-Truth 'finished with a stopped download'
    $screen = "$(Read-Screen)"
    $exit = [regex]::Match($screen, 'EXIT=(\d+)\.')
    $code = $exit.Groups[1].Value
    # npm ends with 0 here. Setup must not call that success when the product does not start, and must say so.
    Assert-That (-not (Test-Starts 'tasks')) "$name the stopped download left a Tasks that does not start"
    Assert-That ($exit.Success -and $code -ne '0') "$name exit code is not 0 (got '$code')"
    Assert-That (-not ($screen -match 'Installed:[^\r\n]*Tasks')) "$name Tasks is not listed as installed"
    Assert-That ($screen -match '(?s)Installing Opum Tasks.*(Not installed|may not start|To repair|did not install)') "$name setup says that Tasks is not there"
    Close-Window
    # The download works again: the same command must now put it right.
    Set-Hold ''
    Open-Window $shell "$name-again"
    $script:Asked = @()
    Send-Command 'opum setup'
    [void](Answer-Questions 'EXIT=\d+\.' 300)
    Note-Screen 'run again'
    Note-Disk 'after run again'
    Note-Truth 'after run again'
    Assert-Repaired $name
    Close-Window
  } catch { $script:Fails++; Write-Result "FAIL $name $($_.Exception.Message)" }
}

# Claude Code and Codex, real and without a login, in a folder of their own.
function Install-Agents {
  $script:AgentsDir = Join-Path $root 'agents'
  if (Test-Path (Join-Path $script:AgentsDir 'claude.cmd')) { return }
  $keep = $env:npm_config_prefix
  $env:npm_config_prefix = $script:AgentsDir
  Install-Or-Stop 'AGENTS' @('install', '-g', '@anthropic-ai/claude-code', '@openai/codex')
  $env:npm_config_prefix = $keep
}
function Invoke-Agent([string]$agent, [string[]]$arguments) {
  if ($agent -eq 'codex') { return Invoke-Quiet (@(Join-Path $script:AgentsDir 'node_modules\@openai\codex\bin\codex.js') + $arguments) }
  $start = New-Object Diagnostics.ProcessStartInfo (Join-Path $script:AgentsDir 'node_modules\@anthropic-ai\claude-code\bin\claude.exe')
  foreach ($a in $arguments) { $start.ArgumentList.Add($a) }
  $start.UseShellExecute = $false; $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true; $start.RedirectStandardInput = $true
  $start.WorkingDirectory = $env:USERPROFILE
  $p = [Diagnostics.Process]::Start($start)
  $p.StandardInput.Close()
  $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(120000)) { $p.Kill($true); return @{ Code = 'timeout'; Text = '' } }
  return @{ Code = $p.ExitCode; Text = ($out.Result + $err.Result).Trim() }
}
# Which of the four plugins each agent says it has.
function Get-Plugins([string]$when) {
  $have = @()
  foreach ($agent in 'claude', 'codex') {
    foreach ($what in @('marketplace', 'list'), @('list')) {
      $run = Invoke-Agent $agent (@('plugin') + $what + '--json')
      $text = $run.Text -replace '\s*\r?\n\s*', ' '
      Write-Result "AGENT $when $agent plugin $($what -join ' ') -> exit $($run.Code) : $($text.Substring(0, [Math]::Min(400, $text.Length)))"
    }
    $installed = try { @(($run.Text | ConvertFrom-Json) | ForEach-Object { if ($_.installed) { $_.installed } else { $_ } }) } catch { @() }
    foreach ($name in 'opum-tasks', 'opum-context') {
      if (@($installed | Where-Object { "$($_.id) $($_.name) $($_.pluginId)" -match $name }).Count) { $have += "$agent/$name" }
    }
  }
  Write-Result "PLUGINS $when : $($have -join ' ')"
  return $have
}
function Get-AgentProcesses { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'plugin\b.*(marketplace|install|add)' -and $_.Name -notin 'conhost.exe' }) }
# The window is closed while an agent runs the step that matches $moment.
function Plugin-Scenario([string]$shell, [string]$name, [string]$moment) {
  Write-Result "===== $name"
  try {
    New-Place $name
    Install-Or-Stop 'CORE' @('install', '-g', $CoreTgz, '--ignore-scripts')
    Install-Agents
    $env:CLAUDE_CONFIG_DIR = Join-Path $root "$name\claude"
    $env:CODEX_HOME = Join-Path $root "$name\codex"
    $env:DISABLE_AUTOUPDATER = '1'
    New-Item -ItemType Directory -Force $env:CLAUDE_CONFIG_DIR, $env:CODEX_HOME | Out-Null
    $env:Path = "$script:Prefix;$script:AgentsDir;$basePath"
    Set-Hold ''
    $script:Asked = @()
    Open-Window $shell "$name-first"
    Send-Command 'opum setup'
    # Every question first, then wait for the step itself.
    [void](Answer-Questions 'Enter for none:|Installing Opum Tasks' 240)
    if ("$(Read-Screen)" -notmatch 'Installing Opum') { Send-Line '' }
    $end = (Get-Date).AddSeconds(240); $hit = $null
    while (-not $hit -and (Get-Date) -lt $end) { $hit = Get-AgentProcesses | Where-Object { $_.CommandLine -match $moment } | Select-Object -First 1 }
    Assert-That ([bool]$hit) "$name an agent was seen at /$moment/"
    if ($hit) { Write-Result "  SEEN pid=$($hit.ProcessId) $($hit.Name) $($hit.CommandLine.Substring([Math]::Max(0, $hit.CommandLine.Length - 90)))" }
    Note-Screen 'before the close'
    Close-ByButton
    $left = Get-AgentProcesses
    Write-Result "AGENT PROCESSES left after the close: $($left.Count)"
    $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $have = @(Get-Plugins 'after the close')
    # Without this the run again would prove nothing.
    Assert-That ($have.Count -lt 4) "$name the close left a plugin missing ($($have.Count) of 4 there)"
    Open-Window $shell "$name-again"
    $script:Asked = @()
    Send-Command 'opum setup'
    [void](Answer-Questions 'EXIT=\d+\.' 420)
    Note-Screen 'run again'
    $screen = "$(Read-Screen)"
    $have = @(Get-Plugins 'after run again')
    Assert-That ($have.Count -eq 4) "$name after one run again: all four plugins are there ($($have -join ' '))"
    Assert-That ($screen -notmatch 'Not installed') "$name after one run again: nothing is named as not installed"
    Assert-Repaired $name
    Close-Window
  } catch { $script:Fails++; Write-Result "FAIL $name $($_.Exception.Message)" }
}

try {
  $shells = @(@("$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe", 'ps51'), @((Get-Command pwsh).Source, 'ps7'))
  foreach ($pair in $shells) {
    $shell = $pair[0]; $s = $pair[1]
    if ($Set -eq 'download') {
      Scenario $shell "$s-download" '^(tasks|context)(-win32-x64)?-\d 0' '(tasks|context)' 'opum setup' 'Installing Opum Tasks \.\.\.' $null
    }
    if ($Set -eq 'extract') {
      Scenario $shell "$s-extract" '^tasks-win32-x64- 0.6' 'tasks-win32' 'opum setup' 'Installing Opum Tasks \.\.\.' $null
    }
    if ($Set -eq 'second') {
      Scenario $shell "$s-second" '^context-win32-x64- 0.6' 'context-win32' 'opum setup' 'Installing Opum Context \.\.\.' $null
    }
    if ($Set -eq 'stall') { Stall-Scenario $shell "$s-stall" }
    if ($Set -eq 'plugin') {
      Plugin-Scenario $shell "$s-market" 'marketplace\W+add'
      Plugin-Scenario $shell "$s-install" 'plugin\W+(install|add)\W+opum-'
    }
    if ($Set -eq 'update') {
      Scenario $shell "$s-update" '^tasks-win32-x64- 0.6' 'tasks-win32' 'opum update' 'opum update; [^\r\n]*' {
        Install-Or-Stop 'OLD' @('install', '-g', '@opum-ai/tasks@1.0.1', '@opum-ai/context@1.0.1', '--ignore-scripts')
        Note-Disk 'the older version, before update'
        Note-Truth 'the older version, before update'
      }
    }
  }
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Write-Result "END fails=$($script:Fails) $(Get-Date -Format o)"
}
if ($script:Fails) { exit 1 }
