# Measurement only, never merges. Real key presses into conhost, in Windows PowerShell 5.1 and 7.
param([string]$Results, [string]$Set)
. (Join-Path $PSScriptRoot 'drive.ps1')
Start-Log $Results $Set
$keys = Join-Path $PSScriptRoot 'keys.cjs'
$e = [char]0xE9
$q1 = 'your repository\? \[Y/n\]'
$q2 = 'people and agents\? \[Y/n\]'
$ql = 'Enter for none:'
function Get-Ours { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*keys.cjs*' -or $_.CommandLine -like '*child.cjs*' }) }
function Note-Screen([string]$what) {
  Write-Result "SCREEN $($script:W.Name) $what"
  "$(Read-Screen)" -split "`n" | Where-Object { $_ } | Select-Object -Last 14 | ForEach-Object { Write-Result "  | $_" }
}
function Start-Keys([string]$mode, [string]$more = '') { Send-Line "node '$keys' $mode $more" }
function Step([string]$name, [scriptblock]$body) {
  if ($script:Abort) { return }
  try {
    Send-Line 'Clear-Host'; Start-Sleep -Milliseconds 700; $script:W.Mark = 0
    & $body
  } catch { $script:Fails++; Write-Result "FAIL $($script:W.Name) $name $($_.Exception.Message)" }
  Note-Screen $name
  $left = @(Get-Ours)
  if ($left.Count) { $script:Fails++; Write-Result "FAIL $($script:W.Name) $name left $($left.Count) node"; $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
}
# Which of the processes are there now. The bystander is outside the window and must survive everything.
function Note-Alive([string]$when) {
  $nodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'")
  $count = { param($like) @($nodes | Where-Object { $_.CommandLine -like $like }).Count }
  $shell = [bool](Get-Process -Id $script:W.Id -ErrorAction SilentlyContinue)
  $core = & $count '*keys.cjs*'
  $npm = (& $count '*child.cjs*stubborn') + (& $count '*child.cjs*npm')
  $grand = & $count '*child.cjs*grand*'
  $other = [bool](Get-Process -Id $script:Bystander.Id -ErrorAction SilentlyContinue)
  Write-Result "ALIVE $($script:W.Name) $when driver=$PID ctrl-c-seen-by-driver=$([Win]::Received) shell=$shell core=$core npm=$npm grandchild=$grand bystander=$other"
  foreach ($n in $nodes) {
    $role = if ($n.ProcessId -eq $script:Bystander.Id) { 'bystander' }
      elseif ($n.CommandLine -like '*keys.cjs*') { 'core' }
      elseif ($n.CommandLine -like '*child.cjs*grand*') { 'npm-grandchild' }
      elseif ($n.CommandLine -like '*child.cjs*') { 'npm-stand-in' } else { 'other' }
    Write-Result "  PROC pid=$($n.ProcessId) parent=$($n.ParentProcessId) $($n.Name) role=$role"
  }
  if ($shell) { $sh = Get-Process -Id $script:W.Id; Write-Result "  PROC pid=$($script:W.Id) $($sh.ProcessName) role=window-shell" }
  if (-not $other) { $script:Fails++; Write-Result "FAIL $($script:W.Name) the bystander is gone" }
}
[void][Win]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
[Win]::Catch()
$node = (Get-Command node).Source
$script:Bystander = Start-Process -PassThru -WindowStyle Hidden -FilePath $node -ArgumentList '-e "setInterval(()=>{},1000)"'
Write-Result "BYSTANDER pid=$($script:Bystander.Id) driver=$PID"
try {
  foreach ($shell in @("$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe", (Get-Command pwsh).Source)) {
    $s = if ($shell -like '*pwsh*') { 'ps7' } else { 'ps51' }
    $script:Abort = $false
    try {
      Open-Window $shell "$s"
      if ($Set -eq 'begun') {
    foreach ($begun in @(@('n', 'false'), @('y', 'true'))) {
      Step "a begun $($begun[0]), Enter after the question" {
        Start-Keys 'late'
        if (Wait-Screen 'SLEEPING' 60 'busy') { Set-Front; [Win]::Text($begun[0]) }
        [void](Wait-Screen $q1 30 'question')
        Start-Sleep -Seconds 1
        Note-Screen 'before Enter'
        Assert-Screen 'R=(true|false)' $false 'the begun line answered nothing by itself'
        Set-Front; [Win]::Enter()
        [void](Wait-Screen "R=$($begun[1]) close=closed" 20 "a begun $($begun[0]) and Enter give $($begun[1])")
      }
    }
    Step 'a begun n while the reader is closed' {
      Start-Keys 'between'
      if (Wait-Screen $q1 60 'question') { Send-Line 'y' }
      if (Wait-Screen 'SLEEPING' 30 'busy') { Set-Front; [Win]::Text('n') }
      [void](Wait-Screen $q2 30 'second question')
      Start-Sleep -Seconds 1
      Note-Screen 'before Enter'
      Set-Front; [Win]::Enter()
      [void](Wait-Screen 'R=false close=closed' 20 'a begun n and Enter give false')
    }
    Step 'Enter alone before the question' {
      Start-Keys 'late'
      if (Wait-Screen 'SLEEPING' 60 'busy') { Set-Front; [Win]::Enter() }
      [void](Wait-Screen $q1 30 'question')
      Start-Sleep -Seconds 3
      Assert-Screen 'R=(true|false)' $false 'the early Enter answered nothing'
      Send-Line 'n'
      [void](Wait-Screen 'R=false close=closed' 20 'typed answer read')
    }
      }
      if ($Set -eq 'one') {
    Step 'npm: one press, it tidies up' {
      Start-Keys 'npm'
      if (Wait-Screen $q1 60 'question') { Send-Line 'y' }
      if (Wait-Screen 'NPM_WORKING' 30 'npm runs') { Start-Sleep 1; Note-Alive 'before the press'; Send-CtrlC }
      Start-Sleep 1
      Note-Alive '1 s after the press'
      [void](Wait-Screen 'NPM_TIDIED' 30 'npm got the press and finished')
      Start-Sleep 2
      Note-Alive 'after npm tidied'
      Assert-Screen 'END stopped asked' $true 'Core waited, and ended as asked'
      Assert-Screen 'Waiting for npm to finish cleanly' $true 'the waiting line'
      Assert-Screen 'NPM_ASKED 2' $false 'npm was asked once'
      Test-StillOpen '130'
    }
      }
      if ($Set -eq 'two') {
    Step 'npm: a second press forces' {
      Start-Keys 'stubborn'
      if (Wait-Screen $q1 60 'question') { Send-Line 'y' }
      if (Wait-Screen 'NPM_WORKING' 30 'npm runs') { Start-Sleep 1; Note-Alive 'before the first press'; Send-CtrlC }
      [void](Wait-Screen 'NPM_ASKED 1' 20 'first press reaches npm')
      Start-Sleep 3
      Note-Alive '3 s after the first press'
      $alive = @(Get-Ours | Where-Object { $_.CommandLine -notlike '*grand*' }).Count
      if ($alive -eq 2) { Write-Result "PASS $($script:W.Name) Core and npm both run after one press" }
      else { $script:Fails++; Write-Result "FAIL $($script:W.Name) after one press $alive of Core and npm run, expected 2" }
      Send-CtrlC
      Start-Sleep 3
      Note-Alive '3 s after the second press'
      Assert-Screen 'END stopped forced' $true 'Core forced and said so'
      Test-StillOpen '130'
    }
      }
      Note-Alive 'at the end of the window'
      Close-Window
    } catch { $script:Fails++; Write-Result "FAIL $s $($_.Exception.Message)" }
  }
} finally {
  Stop-Process -Id $script:Bystander.Id -Force -ErrorAction SilentlyContinue
  Write-Result "END fails=$($script:Fails)"
}
if ($script:Fails) { exit 1 }
