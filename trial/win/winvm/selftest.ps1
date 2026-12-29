# Proves drive.ps1 on a build machine, without opum setup. Not for the VM.
param([string]$Trial, [string]$Pwsh, [string]$Set)
. (Join-Path $PSScriptRoot 'drive.ps1')
Start-Log (Join-Path $Trial 'results') $Set
# A machine-wide npm setting would win over the user's own folder. Taken off this process only, and said.
Get-ChildItem Env: | Where-Object { $_.Name -like 'npm_config_*' } | ForEach-Object { Write-Result "IGNORED $($_.Name)=$($_.Value)"; Remove-Item "Env:$($_.Name)" }
$node = Join-Path $env:USERPROFILE 'node22'
$env:Path = "$node;$env:APPDATA\npm;" + (($env:Path -split ';' | Where-Object { $_ -and -not (Test-Path (Join-Path $_ 'node.exe')) }) -join ';')
$prefix = "$(& (Join-Path $node 'npm.cmd') prefix -g)".Trim()
Write-Result "npm=$node\npm.cmd global=$prefix"
if (-not $prefix.StartsWith($Trial, [StringComparison]::OrdinalIgnoreCase)) { throw "global folder is not temporary: $prefix" }
$port = 4875
$server = Start-Process -PassThru -WindowStyle Hidden -FilePath (Join-Path $node 'node.exe') -ArgumentList "`"$PSScriptRoot\registry.mjs`" `"$Trial`" $port"
$env:npm_config_registry = "http://127.0.0.1:$port/"
$ask = Join-Path $Trial 'ask.cjs'
[IO.File]::WriteAllText($ask, @'
const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
rl.on("SIGINT", () => { console.log("Stopped by key."); process.exit(130); });
rl.question("NQ_A [Y/n] ", (a) => rl.question("NQ_B: ", (b) => { console.log("GOT=<" + a + "><" + b + ">"); process.exit(0); }));
'@)
$slow = Join-Path $Trial 'slow.cjs'
[IO.File]::WriteAllText($slow, 'process.on("SIGINT", () => { console.log("Stopped during work."); process.exit(130); }); console.log("WORKING"); setTimeout(() => {}, 60000);')
try {
  foreach ($shell in @("$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe", $Pwsh)) {
    $s = if ($shell -like '*pwsh*') { 'ps7' } else { 'ps51' }
    try {
      Open-Window $shell "$Set-$s-keys"
      Set-TestPath '$env:USERPROFILE\node22;$env:APPDATA\npm'
      Send-Line 'Write-Host "REDIR=$([Console]::IsInputRedirected)/$([Console]::IsOutputRedirected) EDITION=$($PSVersionTable.PSVersion.Major)"'
      [void](Wait-Screen 'REDIR=False/False EDITION=\d' 30 'input and output are the window')
      Send-Line "node '$ask'"
      if (Wait-Screen 'NQ_A \[Y/n\]' 60 'first question') { Send-Line '' }
      if (Wait-Screen 'NQ_B:' 30 'second question') { Send-Line ("test-skills Jos" + [char]0xE9) }
      [void](Wait-Screen ("GOT=<><test-skills Jos" + [char]0xE9 + ">") 30 'Enter and typed text arrived, letter intact')
      Send-Line "node '$ask'"
      if (Wait-Screen 'NQ_A \[Y/n\]' 60 'question again') { Send-CtrlC }
      [void](Wait-Screen 'Stopped by key\.' 30 'Ctrl-C at a question')
      Test-StillOpen '130'
      Send-Line "node '$slow'"
      if (Wait-Screen 'WORKING' 60 'work began') { Send-CtrlC }
      [void](Wait-Screen 'Stopped during work\.' 30 'Ctrl-C during work')
      Test-StillOpen '130'
      # Control: this one must FAIL, or a PASS above means nothing.
      [void](Wait-Screen 'THIS_TEXT_IS_NEVER_SHOWN' 3 'CONTROL expected to fail')
      Close-Window
      Open-Window $shell "$Set-$s-install"
      Set-TestPath '$env:USERPROFILE\node22;$env:APPDATA\npm'
      Send-Line "irm http://127.0.0.1:$port/install.ps1 | iex"
      [void](Wait-Screen ([regex]::Escape("Its global folder is $env:APPDATA\npm\node_modules")) 90 'install.ps1 names the global folder, letters intact')
      [void](Wait-Screen 'PS [^\n>]*>' 90 'install.ps1 came back to the prompt')
      Send-Line 'Write-Host "END_RC=$LASTEXITCODE."'
      [void](Wait-Screen 'END_RC=-?\d+\.' 30 'window still open')
      Close-Window
      & (Join-Path $node 'npm.cmd') uninstall -g '@opum-ai/core' | Out-Null
    } catch { Write-Result "FAIL $s $($_.Exception.Message)" }
  }
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Write-Result "END fails=$($script:Fails)"
}
