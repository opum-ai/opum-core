# Measurement only, never merges. Real key presses into conhost, in Windows PowerShell 5.1 and 7.
# Every case with real keys in one go; the final run uses this and the `two` set of run.ps1.
param([string]$Results)
. (Join-Path $PSScriptRoot 'drive.ps1')
Start-Log $Results 'all'
[void][Win]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
[Win]::Catch()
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
try {
  foreach ($shell in @("$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe", (Get-Command pwsh).Source)) {
    $s = if ($shell -like '*pwsh*') { 'ps7' } else { 'ps51' }
    Open-Window $shell "$s"
    Step 'answers, through iex' {
      Send-Line "'node ''$keys'' answers' | Invoke-Expression"
      if (Wait-Screen $q1 60 'first question') { Send-Line 'maybe' }
      [void](Wait-Screen 'Please answer y or n\.' 30 'wrong answer named')
      if (Wait-Screen $q1 30 'asked again') { Send-Line 'n' }
      if (Wait-Screen $q2 30 'second question') { Send-Line '' }
      if (Wait-Screen $ql 30 'list') { Send-Line '9' }
      [void](Wait-Screen 'There is no number 9\.' 30 'wrong number named')
      if (Wait-Screen $ql 30 'list line again') { Send-Line "jos$e" }
      [void](Wait-Screen "There is no skill `"?jos$e`"?\." 30 'letter intact')
      if (Wait-Screen $ql 30 'list line again') { Send-Line '1, 3' }
      [void](Wait-Screen ([regex]::Escape('R=[false,true,["opum-output-styles","test-skills"]] close=closed')) 30 'results')
      Test-StillOpen '0'
    }
    # The question is open and nothing was typed before it: one ordinary Enter takes the default, yes.
    Step 'Enter at an open question' {
      Start-Keys 'one'
      if (Wait-Screen $q1 60 'question') { Start-Sleep -Seconds 1; Note-Screen 'before Enter'; Assert-Screen 'R=(true|false)' $false 'still open before Enter'; Set-Front; [Win]::Enter() }
      [void](Wait-Screen 'R=true close=closed' 20 'one ordinary Enter answers yes')
      Test-StillOpen '0'
    }
    Step 'Ctrl-C at a question' {
      Start-Keys 'one'
      if (Wait-Screen $q1 60 'question') { Send-CtrlC }
      [void](Wait-Screen 'STOPPED close=stopped' 30 'stopped')
      Test-StillOpen '130'
    }
    Step 'Ctrl-D at a question' {
      Start-Keys 'one'
      if (Wait-Screen $q1 60 'question') { Set-Front; [Win]::CtrlKey(68) }
      [void](Wait-Screen 'STOPPED close=stopped' 30 'stopped')
      Test-StillOpen '130'
    }
    Step 'Ctrl-Z at a question' {
      Start-Keys 'one'
      if (Wait-Screen $q1 60 'question') { Set-Front; [Win]::CtrlKey(90) }
      Start-Sleep -Seconds 2
      Note-Screen 'two seconds after Ctrl-Z'
      Send-Line 'n'
      [void](Wait-Screen 'R=false close=closed' 30 'question still answers after Ctrl-Z')
      Test-StillOpen '0'
    }
    Step 'Ctrl-Z and Enter' {
      Start-Keys 'one'
      if (Wait-Screen $q1 60 'question') { Set-Front; [Win]::CtrlKey(90); [Win]::Enter() }
      Start-Sleep -Seconds 2
      Note-Screen 'two seconds after Ctrl-Z Enter'
      if (@(Get-Ours).Count) { Write-Result 'NOTE node still waits'; Send-CtrlC; Start-Sleep -Seconds 1 }
    }
    Step 'Enter before the question' {
      Start-Keys 'late'
      if (Wait-Screen 'SLEEPING' 60 'busy') { Send-Line ''; Send-Line 'y' }
      [void](Wait-Screen $q1 30 'question')
      Start-Sleep -Seconds 3
      Assert-Screen 'R=(true|false)' $false 'early Enter answered nothing'
      Send-Line 'n'
      [void](Wait-Screen 'R=false close=closed' 30 'typed answer read')
    }
    Step 'Enter while the reader is closed' {
      Start-Keys 'between'
      if (Wait-Screen $q1 60 'question') { Send-Line 'n' }
      if (Wait-Screen 'SLEEPING' 30 'busy') { Send-Line ''; Send-Line 'y' }
      [void](Wait-Screen $q2 30 'second question')
      Start-Sleep -Seconds 3
      Assert-Screen 'R=(true|false)' $false 'early Enter answered nothing'
      Send-Line 'n'
      [void](Wait-Screen 'R=false close=closed' 30 'typed answer read')
    }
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
    Step 'npm: one press, it tidies up' {
      Start-Keys 'npm'
      if (Wait-Screen $q1 60 'question') { Send-Line 'y' }
      if (Wait-Screen 'NPM_WORKING' 30 'npm runs') { Start-Sleep 1; Send-CtrlC }
      [void](Wait-Screen 'NPM_TIDIED' 30 'npm got the press and finished')
      Start-Sleep 2
      Assert-Screen 'END stopped asked' $true 'Core waited, and ended as asked'
      Assert-Screen 'Waiting for npm to finish cleanly' $true 'the waiting line'
      Assert-Screen 'NPM_ASKED 2' $false 'npm was asked once'
      Test-StillOpen '130'
    }
    Step 'npm: a second press forces' {
      Start-Keys 'stubborn'
      if (Wait-Screen $q1 60 'question') { Send-Line 'y' }
      if (Wait-Screen 'NPM_WORKING' 30 'npm runs') { Start-Sleep 1; Send-CtrlC }
      [void](Wait-Screen 'NPM_ASKED 1' 20 'first press reaches npm')
      Start-Sleep 3
      $alive = @(Get-Ours | Where-Object { $_.CommandLine -notlike '*grand*' }).Count
      if ($alive -eq 2) { Write-Result "PASS $($script:W.Name) Core and npm both run after one press" }
      else { $script:Fails++; Write-Result "FAIL $($script:W.Name) after one press $alive node run, expected 2" }
      Send-CtrlC
      Start-Sleep 3
      Assert-Screen 'END stopped forced' $true 'Core forced and said so'
      Test-StillOpen '130'
    }
    Step 'programs started afterwards' {
      Start-Keys 'after'
      if (Wait-Screen $q1 60 'question') { Send-Line 'y' }
      if (Wait-Screen 'CHILD_Q:' 30 'child asks') { Send-Line "abc jos$e" }
      [void](Wait-Screen "CHILD_GOT=<abc jos$e>" 30 'child got its keys')
      Assert-Screen "CHILD_Q: aabb" $false 'no doubled echo'
      if (Wait-Screen 'CHILD_WAITING' 30 'second child') { Start-Sleep 1; Send-CtrlC }
      Start-Sleep 2
      Test-StillOpen '130'
      Assert-Screen 'CHILD stopped' $true 'Core saw the stop of the running program'
      Send-Line "Write-Host ('AF' + 'TER')"
      [void](Wait-Screen '(?m)^AFTER' 30 'the shell takes keys as usual')
    }
    Close-Window
    # The window closed by its button, with a half-typed y.
    Open-Window $shell "$s-close"
    if (-not $script:Abort) {
      $file = Join-Path $Results "$s-close.txt"
      Start-Keys 'one' "'$file'"
      if (Wait-Screen $q1 60 'question') {
        Set-Front; [Win]::Text('y'); Start-Sleep 1
        Note-Screen 'before closing'
        # Control: the search that must find nothing afterwards must find the program now.
        $before = @(Get-Ours).Count
        if ($before -lt 1) { $script:Fails++; Write-Result "FAIL $s the search for node finds nothing while a question is open" }
        $posted = [Win]::CloseButton($script:W.Hwnd)
        Write-Result "NOTE close button sent=$posted node-before=$before"
        $end = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $end -and @(Get-Ours).Count) { Start-Sleep -Milliseconds 500 }
        $left = @(Get-Ours).Count
        $gone = -not (Get-Process -Id $script:W.Id -ErrorAction SilentlyContinue)
        Write-Result "NOTE shell-gone=$gone node-left=$left"
        if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file | ForEach-Object { Write-Result "  FILE $_" } } else { Write-Result '  FILE none' }
        if ($left -or -not $gone -or (Select-String -Path $file -Pattern 'WOULD-INSTALL|answer=true' -Quiet)) { $script:Fails++; Write-Result "FAIL $s closed window" }
        else { Write-Result "PASS $s closed window: no answer, nothing left" }
        Get-Ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
      }
      Stop-Process -Id $script:W.Id -Force -ErrorAction SilentlyContinue
    }
  }
} finally {
  Write-Result "END fails=$($script:Fails)"
}
if ($script:Fails) { exit 1 }
