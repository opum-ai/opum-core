# Installs Opum Core with npm or Bun, then starts opum setup. In a visible window the
# process still ends with exit code 0 when the install stops, by design; from a batch
# file, add "; exit $LASTEXITCODE" after the command to see that.
$opumSetupArgs = $args
& {
function Install-Opum {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '')]
    param()
    Set-StrictMode -Off
    $ErrorActionPreference = 'Continue'

    # Every text a person reads.
    # A command a person copies carries .cmd where the program is a .cmd file, because
    # Windows PowerShell 5.1 refuses the .ps1 file that npm, pnpm and Yarn put beside it.
    # Bun and Volta put an opum.exe there, so plain opum stays.
    $text = @{
        Unchanged = "`nNothing was changed."
        NoNode = 'Opum needs Node.js 22 or newer, and this computer has no Node.js.'
        OldNode = 'Opum needs Node.js 22 or newer. This computer has {0}.'
        NoGit = 'Opum needs Git, and this computer has no Git.'
        Winget = "Install it with:`n  winget install {0}"
        Page = 'Get it from {0}'
        Reopen = 'Then open a new terminal and run the Opum command again.'
        NoNpm = "Opum needs npm, and this computer has no npm.`nIt normally comes with Node.js. Get both from https://nodejs.org/en/download"
        Processor = 'Opum runs on x64 and arm64 processors. This Node.js is built for {0}.'
        NoTerminal = "There is no terminal here to ask questions. To install Opum without questions, run:`n  & ([scriptblock]::Create((irm https://opum.ai/install.ps1))) --yes`nThis installs Core, Tasks and Context, and Tracker if Bun is there."
        BadVersion = 'OPUM_VERSION must be a full version from 1.0.3 on, such as 1.0.3. It is "{0}".'
        RegistryOld = "npm's registry offers Opum Core {0}, and this script needs {1} or newer.`nIf you use a registry of your own, it may not have the new version yet."
        ReadOnly = "{0} can't write to its global folder:`n  {1}`nGive npm a folder of your own:`n  mkdir `"`$HOME\npm-global`"`n  npm.cmd config set prefix `"`$HOME\npm-global`"`n  `$env:Path = `"`$HOME\npm-global;`$env:Path`"`nAdd that folder to Path in the Windows settings too, so that it stays.`nOr install Node.js with a version manager such as nvm or fnm.`nThen run the Opum command again."
        OtherTool = "Opum Core {0} is here already, installed with {1}. Update it with the same tool:`n  {2}@opum-ai/core@{3}`nThen run:`n  {4} setup"
        BunRepair = "Opum Core is installed, but it doesn't start. Repairing with Bun also installs your other global Bun packages again. Changes you made inside them are lost.`nTo repair it, run this command, and then this script again:`n  {0}"
        ForeignBun = "Another program named opum is already there:`n  {0}`nOpum Core can't be installed beside it with Bun."
        ForeignNpm = "Another program named opum is already there:`n  {0}`nnpm would remove it, so nothing was changed.`nMove or rename it, then run this again."
        Using = "Using {0} {1} at {2}`nIts global folder is {3}"
        Installing = 'Installing Opum Core {0} ...'
        Replacing = 'Replacing Opum Core {0} with {1} ...'
        Already = 'Opum Core {0} is already installed.'
        Failed = "{0} could not install Opum Core. The message above says why.`nTo try again, run the same command."
        FailedSilently = "{0} could not install Opum Core.`nTo try again, run the same command."
        BadAnswer = "{0} gave an answer this script can't use: `"{1}`". Nothing was changed. Check your npm settings, for example the file .npmrc in your home folder."
        Interrupted = 'The install was stopped. If Opum Core does not start, run the same command again.'
        Unknown = 'opum: unknown option "{0}". Run opum.cmd setup --help.'
        NoValue = 'opum: {0} needs a list. Run opum.cmd setup --help.'
        Help = @'
Usage: opum setup [options]

Installs Opum's products, and its plugins for Claude Code and Codex.
It asks before it installs. You can run it again at any time.

Options:
  --yes               Don't ask. Installs Tasks, Context, and Tracker if Bun is there
  --products <list>   tasks, context, tracker, or none
  --skills <list>     Names of skills, all, or none
  --agents <list>     claude, codex
  --no-agents         Leave the coding agents alone
  --dry-run           Show the steps, change nothing
  --help              Print this help

Lists are separated by commas: --products tasks,context
'@
        DryRun = "Nothing is changed. The script would run:`n  {0}@opum-ai/core@{1}`n  {2} setup`nAfter Core is installed, {2} setup --dry-run shows the rest."
        InProject = "{0}'s global folder lies inside the project folder you are in:`n  {1}`nRun the command again from another folder, for example your home folder."
        Stopped = 'The Opum installer stopped with code {0}.'
        SeeAbove = ' The message above says why.'
        Hidden = "{0} is only found inside the folder you are in:`n  {1}`nRun the command again from another folder, for example your home folder."
        NoFolder = "{0} did not name its global folder.`nRun {1} to see why, then run the Opum command again."
        Missing = "This file of Opum Core is missing:`n  {0}`nInstall Core again with:`n  {1}@opum-ai/core@{2}`nThen run the Opum command again."
        NoAnswer = "The command of Opum Core does not answer:`n  {0}`nInstall Core again with:`n  {1}@opum-ai/core@{2}`nThen run this script again."
        GoneFolder = "The folder you are in no longer exists.`nRun the command again from another folder, for example your home folder."
    }

    # PowerShell turns tasks,context into a list; join it again.
    $options = @($opumSetupArgs | ForEach-Object { $_ -join ',' })
    $redirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected
    $unattended = $redirected -or $options -contains '--yes'

    # Ends with a code. Never exit, which would close the window; without a
    # person, throw, so that the caller sees the failure.
    # $said: this script printed a message that says why.
    function Complete-Install([int]$code, [bool]$said = $true) {
        $global:LASTEXITCODE = $code
        if ($code -ne 0 -and $unattended) { throw (($text.Stopped -f $code) + $(if ($said) { $text.SeeAbove })) }
    }
    function Show-Stop([string]$message, [bool]$said = $true) {
        Write-Host $message
        Write-Host $text.Unchanged
        Complete-Install 1 $said
    }
    # An answer that can't be used, shown cut and without control characters.
    function Show-Unusable([string]$tool, [string]$answer) {
        $shortened = $answer -replace '\p{C}', ' '
        if ($shortened.Length -gt 80) { $shortened = $shortened.Substring(0, 80) }
        Write-Host ($text.BadAnswer -f $tool, $shortened)
        Complete-Install 1
    }
    function Find-Program([string]$name) {
        Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
    }
    function Get-Typed([string]$name) {
        if ((Find-Program $name) -like '*.cmd') { "$name.cmd" } else { $name }
    }
    function Get-Advice([string]$wingetId, [string]$page) {
        if (Find-Program 'winget') { $text.Winget -f $wingetId } else { $text.Page -f $page }
        $text.Reopen
    }

    function Get-Ended([string]$path) { [IO.Path]::GetFullPath($path).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar }
    function Test-Contain([string]$outer, [string]$inner) { (Get-Ended $inner).StartsWith((Get-Ended $outer), [StringComparison]::OrdinalIgnoreCase) }
    function Test-Same([string]$one, [string]$other) { (Test-Folder $one) -and (Test-Folder $other) -and (Get-Ended $one) -eq (Get-Ended $other) }
    # A full path on one line. Windows needs a drive or a share.
    function Test-Folder([string]$path) {
        $full = if ([IO.Path]::DirectorySeparatorChar -eq '\') { '^([A-Za-z]:[\\/]|\\\\)' } else { '^/' }
        $path -match $full -and $path -notmatch '[\r\n"<>|*?]'
    }
    # True when the package folder of Core lies in Bun's global folder, by the
    # same rules the script itself uses: beside the bin folder, or as Bun's own
    # settings name it. Only then is an opum in Bun's command folder this Core.
    function Test-BunCore([string]$binFolder) {
        $bunHome = if ($binFolder) { Split-Path -Parent $binFolder } else { '' }
        if (-not $bunHome) { $bunHome = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } elseif ($userHome) { Join-Path $userHome '.bun' } else { '' } }
        $bunGlobal = if ($env:BUN_INSTALL_GLOBAL_DIR) { $env:BUN_INSTALL_GLOBAL_DIR } elseif ($bunHome) { Join-Path $bunHome 'install/global' } else { '' }
        $bunCore = if ($bunGlobal) { Join-Path $bunGlobal 'node_modules/@opum-ai/core' } else { '' }
        [bool]($bunCore -and (Test-Path -LiteralPath $bunCore))
    }

    # Core's rule for the project folder: the nearest folder with .git below home,
    # or else the start folder. A start in home, above it or in the root of a
    # drive has none. Names are compared, without regard to case.
    function Test-InProject([string]$folder, [string]$start) {
        # Without a home folder, the root of the drive stands for it.
        $userHome = if ($userHome) { $userHome } else { [IO.Path]::GetPathRoot($start) }
        if ((Test-Contain $start $userHome) -or (Get-Ended $start) -eq (Get-Ended ([IO.Path]::GetPathRoot($start)))) { return $false }
        $project = $start
        for ($at = $start; $at; $at = Split-Path -Parent $at) {
            if (Test-Path -LiteralPath (Join-Path $at '.git')) {
                if (-not (Test-Contain $at $userHome)) { $project = $at }
                break
            }
        }
        Test-Contain $project $folder
    }

    # The PATH folder left out below that holds a program of this name, if any.
    function Find-Skipped([string]$name) {
        foreach ($folder in $skipped) {
            foreach ($file in $name, "$name.exe", "$name.cmd") {
                if (Test-Path -LiteralPath (Join-Path $folder $file) -PathType Leaf) { return $folder }
            }
        }
    }

    # What a program prints, read as UTF-8, which npm and Bun write, whatever the
    # console's code page is, and also where there is no console. With a time limit
    # its error output is kept too, and it is ended at the limit. What it started can
    # hold the output open after it has ended; then what has arrived is the answer.
    function Read-Program([string]$file, [string]$arguments, [int]$limit = -1, [string]$folder = (Get-Location).ProviderPath) {
        $utf8 = New-Object System.Text.UTF8Encoding $false
        $info = New-Object System.Diagnostics.ProcessStartInfo -Property @{
            FileName = $file
            Arguments = $arguments
            UseShellExecute = $false
            RedirectStandardInput = $true
            RedirectStandardOutput = $true
            StandardOutputEncoding = $utf8
            WorkingDirectory = $folder
        }
        if ($limit -gt 0) {
            $info.RedirectStandardError = $true
            $info.StandardErrorEncoding = $utf8
        }
        try {
            $process = [Diagnostics.Process]::Start($info)
            $process.StandardInput.Close()
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $printed = New-Object System.IO.MemoryStream
            $errors = New-Object System.IO.MemoryStream
            $reading = @($process.StandardOutput.BaseStream.CopyToAsync($printed))
            if ($limit -gt 0) { $reading += $process.StandardError.BaseStream.CopyToAsync($errors) }
            if (-not $process.WaitForExit($limit)) {
                # With its own children: npm.cmd runs npm in a node of its own.
                if ($env:SystemRoot) { & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /T /F /PID $process.Id *> $null }
                else { $process.Kill() }
                return @{ Code = -1; Text = ''; Errors = ''; TimedOut = $true }
            }
            $left = if ($limit -gt 0) { [int][Math]::Min(1000, [Math]::Max(0, $limit - $clock.ElapsedMilliseconds)) } else { -1 }
            $null = [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]$reading, $left)
            @{ Code = $process.ExitCode; Text = $utf8.GetString($printed.ToArray()).Trim(); Errors = $utf8.GetString($errors.ToArray()).Trim() }
        } catch {
            return @{ Code = -1; Text = ''; Errors = "$_" }
        }
    }

    # What a command answers to --version, or nothing: it is missing, fails, does
    # not end in time or says no version. Core counts as installed only if it answers.
    function Get-Answer([string]$command) {
        if (-not ($command -and (Test-Path -LiteralPath $command -PathType Leaf))) { return }
        $answer = Read-Program $command '--version' -limit 15000
        if ($answer.Code -eq 0 -and $answer.Text -match '^[0-9]+\.[0-9]+\.[0-9]+\z') { $answer.Text }
    }
    # A path with . and .. taken out, with either slash, for the shims npm writes.
    function Get-FoldedPath([string]$path) {
        $parts = $path.Replace('\', '/').Split('/')
        $kept = New-Object System.Collections.ArrayList
        foreach ($part in $parts) {
            if (-not $part -or $part -eq '.') { continue }
            if ($part -eq '..') { if ($kept.Count -gt 0) { $kept.RemoveAt($kept.Count - 1) }; continue }
            $null = $kept.Add($part)
        }
        $kept -join '/'
    }
    function Test-InCore([string]$path, [string]$core) {
        $full = Get-FoldedPath $path
        $ended = (Get-FoldedPath $core) + '/'
        $full.Length -gt $ended.Length -and $full.StartsWith($ended, [StringComparison]::OrdinalIgnoreCase)
    }
    # True when every program path the shim names is npm's own node beside the
    # command folder or lies inside Core's package folder, and its shape is npm's.
    function Test-NpmShimContent([string]$kind, [string]$text, [string]$commandFolder, [string]$coreFolder) {
        if ($text -match "`0") { return $false }
        $lower = $text.ToLowerInvariant()
        $sawCore = $false
        if ($kind -eq 'cmd') {
            foreach ($mark in '@echo off', 'set dp0=%~dp0', '%dp0%', '%*', '_prog') {
                if (-not $lower.Contains($mark)) { return $false }
            }
            if ($text -match '(^|[\s"''(=])[A-Za-z]:[\\/]') { return $false }
            $refs = [regex]::Matches($text, '(?:%dp0%|%~dp0)[\\/][^\s"'']*')
            if ($refs.Count -eq 0) { return $false }
            foreach ($ref in $refs) {
                $rest = $ref.Value -replace '^(?:%dp0%|%~dp0)[\\/]+', ''
                if ($rest -match '^(node|node\.exe)$') { continue }
                if (-not $rest) { return $false }
                if (-not (Test-InCore ($commandFolder + '/' + $rest) $coreFolder)) { return $false }
                if ($rest -match '(^|[\\/])node_modules[\\/]@opum-ai[\\/]core([\\/]|$)') { $sawCore = $true }
            }
            return $sawCore
        }
        if ($kind -eq 'ps1') {
            foreach ($mark in 'Split-Path $MyInvocation.MyCommand.Definition -Parent', '$basedir', '$exe', '$args', '&') {
                if (-not $lower.Contains($mark.ToLowerInvariant())) { return $false }
            }
            if ($text -match '(^|[\s"''(=])[A-Za-z]:[\\/]') { return $false }
            $refs = [regex]::Matches($text, '\$\{?basedir\}?[\\/][^\s"'']+')
            foreach ($ref in $refs) {
                $rest = $ref.Value -replace '^\$\{?basedir\}?[\\/]+', ''
                if ($rest -match '^(node\$exe|node|node\.exe)$') { continue }
                if (-not $rest) { return $false }
                if (-not (Test-InCore ($commandFolder + '/' + $rest) $coreFolder)) { return $false }
                if ($rest -match '(^|[\\/])node_modules[\\/]@opum-ai[\\/]core([\\/]|$)') { $sawCore = $true }
            }
            if (-not $sawCore) { return $false }
            $calls = [regex]::Matches($text, '&\s*["'']?([^\s"'']+)')
            foreach ($call in $calls) {
                $program = $call.Groups[1].Value
                if ($program -notmatch '^(\$basedir[\\/])?node(\$exe|\.exe)?$') { return $false }
            }
            foreach ($line in ($text -split "`n")) {
                $clean = $line.Trim()
                if ($clean.StartsWith('#') -or $clean -notmatch '&\s') { continue }
                $targets = [regex]::Matches($line, '\$\{?basedir\}?[\\/][^\s"'']+')
                $has = $false
                foreach ($target in $targets) {
                    $rest = $target.Value -replace '^\$\{?basedir\}?[\\/]+', ''
                    if ($rest -match '(^|[\\/])node_modules[\\/]@opum-ai[\\/]core([\\/]|$)') { $has = $true }
                }
                if (-not $has) { return $false }
            }
            return $true
        }
        foreach ($mark in '#!/bin/sh', 'basedir=', 'dirname', '$0', 'exec', 'node', '$@') {
            if (-not $lower.Contains($mark)) { return $false }
        }
        $refs = [regex]::Matches($text, '\$\{?basedir(?:_win)?\}?[\\/][^\s"'']+')
        if ($refs.Count -eq 0) { return $false }
        foreach ($ref in $refs) {
            $rest = $ref.Value -replace '^\$\{?basedir(?:_win)?\}?[\\/]+', ''
            if ($rest -match '^(node|node\.exe|\$PROG_EXE)$') { continue }
            if (-not $rest) { return $false }
            if (-not (Test-InCore ($commandFolder + '/' + $rest) $coreFolder)) { return $false }
            if ($rest -match '(^|[\\/])node_modules[\\/]@opum-ai[\\/]core([\\/]|$)') { $sawCore = $true }
        }
        if (-not $sawCore) { return $false }
        foreach ($line in ($text -split "`n")) {
            $clean = $line.Trim()
            if ($clean.StartsWith('#') -or $clean -notmatch '(^|[;&|]\s*)exec\s') { continue }
            if ($line -notmatch '@opum-ai/core/') { return $false }
        }
        return $true
    }
    # True when the npm command file is missing, or is one of npm's own three forms
    # for Core. Every other file, folder, link or unclear content is foreign.
    function Test-NpmShim([string]$path, [string]$kind, [string]$commandFolder, [string]$coreFolder) {
        $item = $null
        try { $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop } catch { $item = $null }
        if (-not $item) {
            try {
                $parent = Split-Path -Parent $path
                if ($parent -and [IO.Directory]::Exists($parent)) {
                    $leaf = Split-Path -Leaf $path
                    foreach ($entry in [IO.Directory]::GetFileSystemEntries($parent)) {
                        if ([IO.Path]::GetFileName($entry) -eq $leaf) { return $false }
                    }
                    return $true
                }
            } catch { return $false }
            return $true
        }
        if ($item.PSIsContainer -or $item.LinkType -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        try {
            if ($item.Length -gt 100000) { return $false }
            $content = [IO.File]::ReadAllText($path)
        } catch { return $false }
        Test-NpmShimContent -kind $kind -text $content -commandFolder $commandFolder -coreFolder $coreFolder
    }
    # The opum in a folder, by its full path.
    function Get-CommandFile([string]$folder, [string[]]$files) {
        if (-not $folder) { return }
        $found = $files | ForEach-Object { Join-Path $folder $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        if ($found) { $found } else { Join-Path $folder $files[0] }
    }
    # True when `setup --help` of the command ends with 0: setup starts, its files
    # load, and nothing changes. Healthy means this too.
    function Test-Setup([string]$command) {
        if (-not ($command -and (Test-Path -LiteralPath $command -PathType Leaf))) { return $false }
        (Read-Program $command 'setup --help' -limit 15000).Code -eq 0
    }
    # True when the version $one is older than $two, number by number; both are three
    # numbers, so no [version] cast can stumble over long ones.
    function Test-VersionLess([string]$one, [string]$two) {
        $a = $one.Split('.')
        $b = $two.Split('.')
        for ($i = 0; $i -lt 3; $i++) {
            $x = $a[$i].TrimStart([char[]]'0')
            if (-not $x) { $x = '0' }
            $y = $b[$i].TrimStart([char[]]'0')
            if (-not $y) { $y = '0' }
            if ($x.Length -ne $y.Length) { return $x.Length -lt $y.Length }
            $order = [string]::CompareOrdinal($x, $y)
            if ($order -ne 0) { return $order -lt 0 }
        }
        return $false
    }
    # What was typed, as it is shown: no control characters, at most 40.
    function Format-Typed([string]$typed) {
        $shown = $typed -replace '\p{C}'
        if ($shown.Length -gt 40) { $shown.Substring(0, 40) } else { $shown }
    }

    # The tool an opum belongs to when the tool itself can't say: by the folder it
    # lies in, or by what its file starts, as install.sh tells it.
    function Get-Owner([string]$file, [string]$folder) {
        $local = $env:LOCALAPPDATA
        $folders = @(
            @('volta', $voltaBin),
            @('pnpm', $env:PNPM_HOME), @('pnpm', $(if ($local) { Join-Path $local 'pnpm' })),
            @('yarn', $(if ($local) { Join-Path $local 'Yarn/bin' })), @('yarn', $(if ($userHome) { Join-Path $userHome '.yarn/bin' })),
            @('bun', $(if ($env:BUN_INSTALL) { Join-Path $env:BUN_INSTALL 'bin' } elseif ($userHome) { Join-Path $userHome '.bun/bin' }))
        )
        foreach ($known in $folders) {
            if ($known[1] -and (Test-Folder $known[1]) -and (Test-Contain $known[1] $folder) -and ($known[0] -ne 'bun' -or (Test-BunCore $folder))) { return $known[0] }
        }
        $small = Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
        $written = if ($small.Length -lt 8192) { "$(Get-Content -LiteralPath $file -Raw -ErrorAction SilentlyContinue)" }
        if ($written -match '[\\/]\.pnpm[\\/]|[\\/]store[\\/]v[0-9]+[\\/]links[\\/]') { return 'pnpm' }
        if ($written -match '[\\/](\.config[\\/]yarn|\.yarn|yarn[\\/]data)[\\/]global[\\/]') { return 'yarn' }
        if ($written -match '[\\/]\.bun[\\/]install[\\/]global[\\/]' -and (Test-BunCore '')) { return 'bun' }
    }

    # Options are checked before anything is installed, as install.sh does it.
    $valueFor = $null
    foreach ($option in $options) {
        if ($valueFor) {
            if ("$option" -match '^(--|$)') { break }
            $valueFor = $null
        } elseif ($option -cin '--products', '--skills', '--agents') {
            $valueFor = $option
        } elseif ($option -ceq '--help') {
            Write-Host $text.Help
            return Complete-Install 0
        } elseif ($option -cnotin '--yes', '--no-agents', '--dry-run') {
            Write-Host ($text.Unknown -f (Format-Typed "$option"))
            return Complete-Install 2
        }
    }
    if ($valueFor) {
        Write-Host ($text.NoValue -f $valueFor)
        return Complete-Install 2
    }

    # Left out of PATH while this runs: relative folders, the start folder, the
    # project's by Core's rule, and node_modules\.bin of this folder and of those
    # above it. cmd.exe is told not to look in the current
    # folder. The end of this file puts both settings back.
    $start = (Get-Location -PSProvider FileSystem).ProviderPath
    if (-not [IO.Directory]::Exists($start)) { return Show-Stop $text.GoneFolder }
    # A home folder that is empty or no full path counts as none.
    $userHome = $env:USERPROFILE, $HOME | Where-Object { $_ -and (Test-Folder $_) } | Select-Object -First 1
    $kept = @()
    $skipped = @()
    foreach ($entry in ($env:PATH -split [IO.Path]::PathSeparator)) {
        $folder = $entry.Trim('"')
        if (-not $folder) { continue }
        $out = try { -not (Test-Folder $folder) -or (Test-Same $folder $start) -or (Test-InProject $folder $start) } catch { $true }
        if (-not $out -and (Get-Ended $folder) -match '[\\/]node_modules[\\/]\.bin[\\/]$') {
            $out = Test-Contain (Split-Path -Parent (Split-Path -Parent (Get-Ended $folder).TrimEnd('\', '/'))) $start
        }
        if (-not $out) { $kept += $entry }
        else { $skipped += $folder }
    }
    $env:PATH = $kept -join [IO.Path]::PathSeparator
    $env:NoDefaultCurrentDirectoryInExePath = '1'

    # Set here, so that no variable of the person's own session is read.
    $ready = $false
    $entry = $null
    $broken = $false
    $wanted = $env:OPUM_VERSION
    if ($wanted -and -not ($wanted -match '^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\z' -and [version]$wanted -ge [version]'1.0.3')) {
        return Show-Stop ($text.BadVersion -f $wanted)
    }

    # Every program from here to setup starts from the root of the drive, so that
    # no project's settings are read. The finally block gives the folder back.
    Push-Location -LiteralPath ([IO.Path]::GetPathRoot($(if ($userHome) { $userHome } else { $start })))
    try {
        if (-not (Find-Program 'git')) {
            $where = Find-Skipped 'git'
            if ($where) { return Show-Stop ($text.Hidden -f 'Git', $where) }
            $advice = Get-Advice 'Git.Git' 'https://git-scm.com/downloads'
            return Show-Stop (@($text.NoGit) + $advice -join "`n")
        }
        $node = Find-Program 'node'
        $where = if (-not $node) { Find-Skipped 'node' }
        if ($where) { return Show-Stop ($text.Hidden -f 'Node.js', $where) }
        $nodeVersion = try { if ($node) { "$(& $node --version)".Trim().TrimStart('v') } } catch { '' }
        if ("$nodeVersion" -notmatch '^([0-9]+)\.' -or [int]$Matches[1] -lt 22) {
            $first = if ($nodeVersion) { $text.OldNode -f $nodeVersion } else { $text.NoNode }
            $advice = Get-Advice 'OpenJS.NodeJS.LTS' 'https://nodejs.org/en/download'
            return Show-Stop (@($first) + $advice -join "`n")
        }
        $npm = Find-Program 'npm.cmd'
        $bun = Find-Program 'bun'
        if (-not ($npm -or $bun)) {
            $where = Find-Skipped 'npm'
            if ($where) { return Show-Stop ($text.Hidden -f 'npm', $where) }
            return Show-Stop $text.NoNpm
        }
        $processor = "$(& $node -p process.arch)".Trim()
        if (-not $processor) {
            $advice = Get-Advice 'OpenJS.NodeJS.LTS' 'https://nodejs.org/en/download'
            return Show-Stop (@($text.NoNode) + $advice -join "`n")
        }
        if ($processor -notin 'x64', 'arm64') { return Show-Stop ($text.Processor -f $processor) }
        $npmRoot = if ($npm) { Read-Program $npm 'root -g' }

        # Which tool owns the opum command that is here already, if it is not
        # npm's: the one whose own global folder it lies in.
        $opum = Find-Program 'opum'
        $owner = $null
        $here = if ($opum) { Split-Path -Parent $opum }
        $volta = if ($env:VOLTA_HOME) { $env:VOLTA_HOME } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Volta' }
        $voltaBin = if ($volta) { Join-Path $volta 'bin' }
        if ($here -and -not ($npmRoot -and (Test-Folder $npmRoot.Text) -and (Test-Same $here (Split-Path -Parent $npmRoot.Text)))) {
            $asks = @{ pnpm = 'bin -g'; yarn = 'global bin'; bun = 'pm bin -g' }
            foreach ($tool in 'pnpm', 'yarn', 'bun') {
                $program = Find-Program $tool
                if (-not $program) { continue }
                $answer = Read-Program $program $asks[$tool] -limit 15000
                if ($answer.Code -eq 0 -and (Test-Same $here $answer.Text) -and ($tool -ne 'bun' -or (Test-BunCore $answer.Text))) { $owner = $tool; break }
            }
            if (-not $owner) { $owner = Get-Owner $opum $here }
        }
        # Another tool's Core stays with its tool. Bun's own is replaced by Bun, where it is there.
        $other = $owner -and ($owner -ne 'bun' -or -not $bun)

        if ($bun -and (-not $npm -or $owner -eq 'bun')) {
            $manager = $bun
            $name = 'Bun'
            $install = 'add', '-g', '--ignore-scripts'
            $version = "$(& $bun --version)".Trim()
            $bin = Read-Program $bun 'pm bin -g'
            # A Bun that has installed nothing yet cannot say; then its own settings do.
            $bunHome = if ($bin.Code -eq 0 -and (Test-Folder $bin.Text)) { Split-Path -Parent $bin.Text }
            elseif (-not $version) { '' }
            elseif ($env:BUN_INSTALL) { $env:BUN_INSTALL }
            elseif ($userHome) { Join-Path $userHome '.bun' }
            $globalDir = if ($env:BUN_INSTALL_GLOBAL_DIR) { $env:BUN_INSTALL_GLOBAL_DIR } elseif ($bunHome) { Join-Path $bunHome 'install/global' }
            $root = if ($globalDir) { Join-Path $globalDir 'node_modules' } else { '' }
            $commandFolder = if ($bin.Code -eq 0 -and (Test-Folder $bin.Text)) { $bin.Text } elseif ($bunHome) { Join-Path $bunHome 'bin' }
            $commandFiles = 'opum.exe', 'opum.cmd', 'opum'
            $asked = 'bun pm bin -g'
            $view = 'pm view @opum-ai/core version'
            $shown = 'bun add -g --ignore-scripts '
        } else {
            $manager = $npm
            $name = 'npm'
            $install = 'install', '-g', '--no-force', '--ignore-scripts', '--fetch-timeout=120000', '--fetch-retries=1'
            $version = "$(& $npm --version)".Trim()
            $root = if ($npmRoot.Code -eq 0) { $npmRoot.Text } else { '' }
            $commandFolder = if (Test-Folder $root) { Split-Path -Parent $root }
            $commandFiles = @('opum.cmd')
            $asked = 'npm.cmd root -g'
            $view = 'view @opum-ai/core version --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=500 --fetch-timeout=7000'
            $shown = 'npm.cmd install -g --no-force --ignore-scripts '
        }
        if (-not $other -and -not (Test-Folder $root)) {
            # npm answered, but with no full path.
            if ($name -eq 'npm' -and $npmRoot.Code -eq 0) { return Show-Unusable $name $root }
            return Show-Stop ($text.NoFolder -f $name, $asked)
        }

        $core = if ($root) { Join-Path $root '@opum-ai/core' }
        $silent = $false
        if ($other) {
            $has = Get-Answer $opum
            # That tool's Core runs setup itself, if it has the command.
            $help = if ($has) { Read-Program $opum 'setup --help' -limit 15000 }
            $silent = -not $has -or $help.TimedOut
            $ready = -not $silent -and $help.Text -cmatch '^Usage: opum setup'
            $installed = $null
        } else {
            # A manifest that can't be read, or a Core without its command file, counts as no install.
            $entry = Join-Path $core 'bin/opum.cjs'
            $installed = try { (Get-Content -LiteralPath (Join-Path $core 'package.json') -Raw -ErrorAction Stop | ConvertFrom-Json).version } catch { $null }
            if ($root -and (Test-InProject $root $start)) {
                Write-Host ($text.Using -f $name, $version, $manager, $root)
                return Show-Stop ($text.InProject -f $name, $root)
            }
            # An opum in Bun's command folder whose package folder is not in
            # Bun's global folder is another program: Bun is never started
            # because of it, and never writes over it.
            if ($name -eq 'Bun' -and $commandFolder -and -not (Test-BunCore $commandFolder)) {
                $foreignFile = Get-CommandFile $commandFolder $commandFiles
                if ($foreignFile -and (Test-Path -LiteralPath $foreignFile -PathType Leaf)) {
                    return Show-Stop ($text.ForeignBun -f $foreignFile)
                }
            }
            # npm removes whatever stands at its command paths below; stop before it does.
            if ($name -eq 'npm' -and $commandFolder) {
                foreach ($part in @(
                    @('opum', 'sh'),
                    @('opum.cmd', 'cmd'),
                    @('opum.ps1', 'ps1')
                )) {
                    $shim = Join-Path $commandFolder $part[0]
                    if (-not (Test-NpmShim -path $shim -kind $part[1] -commandFolder $commandFolder -coreFolder $core)) {
                        Write-Host ($text.ForeignNpm -f $shim)
                        return Complete-Install 1
                    }
                }
            }
            # Installed means: the files are there, the command answers, and its setup starts.
            if ($installed) {
                $commandFile = Get-CommandFile $commandFolder $commandFiles
                $answer = if (Test-Path -LiteralPath $entry) { Get-Answer $commandFile }
                # Core has setup since 1.0.3; an older one is healthy when it says its version.
                $installed = if ($answer -and ((Test-VersionLess $answer '1.0.3') -or (Test-Setup $commandFile))) { $answer }
                $broken = -not $installed
            }
            # A dry run without Core prints only what the script would run.
            if ($installed -or $options -notcontains '--dry-run') { Write-Host ($text.Using -f $name, $version, $manager, $root) }
        }

        # Only npm's folder is tried: make a file in it, or in the nearest one that
        # exists. A Core that may be current is not refused before its version is
        # known. A dry run writes nothing, so it leaves the write test out.
        $readOnly = $false
        if ($name -eq 'npm' -and -not $other -and $options -notcontains '--dry-run' -and -not ($wanted -and $installed -eq $wanted)) {
            # The folder of the packages, and the one npm writes the commands to.
            foreach ($folder in $root, $commandFolder) {
                while ($folder -and -not (Test-Path -LiteralPath $folder)) { $folder = Split-Path -Parent $folder }
                try {
                    # A random name, made with CreateNew: a file that was there before is
                    # never opened, and only the one this run made is removed again.
                    $probe = $null
                    for ($tries = 0; $tries -lt 5 -and -not $probe; $tries++) {
                        $candidate = Join-Path $folder ".opum-write-test-$PID-$(Get-Random)"
                        if (-not (Test-Path -LiteralPath $candidate)) {
                            [IO.File]::Open($candidate, [IO.FileMode]::CreateNew).Dispose()
                            $probe = $candidate
                        }
                    }
                    if (-not $probe) { throw 'no free name for the write test' }
                    [IO.File]::Delete($probe)
                } catch {
                    $readOnly = $true
                }
            }
            if ($readOnly -and (-not $installed -or ($wanted -and (Test-VersionLess $installed $wanted)))) { return Show-Stop ($text.ReadOnly -f $name, $root) }
        }

        if (-not $wanted -and -not $ready) {
            if ($name -eq 'Bun') {
                # Bun asks a registry only from a folder with a package.json: our own, removed
                # again. A folder that was there before is never used, and only one this run
                # created is removed.
                $temporary = $null
                for ($tries = 0; $tries -lt 5 -and -not $temporary; $tries++) {
                    $candidate = Join-Path ([IO.Path]::GetTempPath()) "opum-$PID-$(Get-Random)"
                    if (-not [IO.Directory]::Exists($candidate)) { $temporary = $candidate }
                }
                if (-not $temporary) { return Show-Stop ($text.FailedSilently -f $name) $false }
                try {
                    $null = [IO.Directory]::CreateDirectory($temporary)
                    [IO.File]::WriteAllText((Join-Path $temporary 'package.json'), '{}')
                    $answer = Read-Program $manager $view -limit 15000 -folder $temporary
                    # Once more when it failed by itself, which is quick. npm retries by itself.
                    if ($answer.Code -ne 0 -and -not $answer.TimedOut) { $answer = Read-Program $manager $view -limit 15000 -folder $temporary }
                } finally {
                    if ([IO.Directory]::Exists($temporary)) { [IO.Directory]::Delete($temporary, $true) }
                }
            } else {
                $answer = Read-Program $manager $view -limit 15000
            }
            if ($answer.Code -ne 0) {
                if ($answer.Errors) {
                    Write-Host $answer.Errors
                    return Show-Stop ($text.Failed -f $name)
                }
                return Show-Stop ($text.FailedSilently -f $name) $false
            }
            $wanted = $answer.Text
            # The number goes on a command line, so nothing but a number passes.
            if ($wanted -notmatch '^[0-9]+\.[0-9]+\.[0-9]+\z') {
                return Show-Unusable $name $wanted
            }
        }
        # The registry's answer below the oldest Core with setup only stands when the
        # installed, healthy Core has setup itself: there is nothing to start otherwise.
        if (-not $other -and (Test-VersionLess $wanted '1.0.3') -and (-not $installed -or (Test-VersionLess $installed '1.0.3'))) {
            return Show-Stop ($text.RegistryOld -f $wanted, '1.0.3')
        }
        # An installed, healthy Core that is at least the wanted one stays, as the same does.
        $keep = $installed -and -not (Test-VersionLess $installed $wanted)

        # What Bun prints to repair Core: it restores a lost file only when forced.
        $repair = if ($name -eq 'Bun') { $shown -replace ' -g ', ' -g --force ' } else { $shown }
        # Core is installed, but it doesn't start: a repair with Bun also
        # installs every other global Bun package again. The person runs the
        # command.
        if (-not $other -and $name -eq 'Bun' -and $broken) {
            return Show-Stop ($text.BunRepair -f ($repair + "@opum-ai/core@$wanted"))
        }
        if ($other) {
            $add = (Get-Typed $owner) + @{ pnpm = ' add -g '; yarn = ' global add '; volta = ' install '; bun = ' add -g ' }[$owner]
            if ($silent) {
                if ($owner -eq 'bun') { $add = 'bun add -g --force ' }
                return Show-Stop ($text.NoAnswer -f $opum, $add, $wanted)
            }
            if (-not $ready) {
                return Show-Stop ($text.OtherTool -f $has, $owner, $add, $wanted, (Get-Typed 'opum'))
            }
        } elseif ($readOnly -and -not $keep) {
            return Show-Stop ($text.ReadOnly -f $name, $root)
        } elseif ($options -contains '--dry-run' -and -not $keep) {
            Write-Host ($text.DryRun -f $shown, $wanted, $(if ($name -eq 'Bun') { 'opum' } else { 'opum.cmd' }))
            return Complete-Install 0
        }
        if ($redirected -and $options -notcontains '--yes' -and $options -notcontains '--dry-run') {
            return Show-Stop $text.NoTerminal
        }

        if ($other) {
            Write-Host ($text.Already -f $has)
            $entry = $null
        } else {
            if ($keep) {
                Write-Host ($text.Already -f $installed)
            } else {
                if ($installed) { Write-Host ($text.Replacing -f $installed, $wanted) }
                else { Write-Host ($text.Installing -f $wanted) }
                $global:LASTEXITCODE = -1
                # Ctrl-C ends this script here; the finally block still says what repairs it.
                $installing = $true
                # npm never installs with force, whatever its settings say: a foreign
                # command in the folder stays byte for byte.
                $savedForce = $env:npm_config_force
                $env:npm_config_force = 'false'
                try {
                    & $manager @install "@opum-ai/core@$wanted"
                    if ($global:LASTEXITCODE -ne 130) { $installing = $false }
                } finally {
                    $env:npm_config_force = $savedForce
                    if ($installing) { Write-Host $text.Interrupted }
                }
                if ($global:LASTEXITCODE -ne 0) {
                    # npm told to say nothing has left no message to point at.
                    $said = -not ($name -eq 'npm' -and (Read-Program $manager 'config get loglevel').Text -eq 'silent')
                    Write-Host $(if ($said) { $text.Failed -f $name } else { $text.FailedSilently -f $name })
                    return Complete-Install 1 $said
                }
                # Bun can name its folder once it has installed something; asked again, as install.sh does it.
                if ($name -eq 'Bun') {
                    $bin = Read-Program $bun 'pm bin -g'
                    if ($bin.Code -eq 0 -and (Test-Folder $bin.Text)) { $commandFolder = $bin.Text }
                }
            }
            # Asked again after npm or Bun has said it worked, now also whether setup
            # starts. Volta keeps what npm installs elsewhere; then its own opum is the one.
            $command = if (-not $keep) { Get-CommandFile $commandFolder $commandFiles }
            if (-not $keep -and -not ((Test-Path -LiteralPath $entry) -and (Get-Answer $command) -eq $wanted -and (Test-Setup $command))) {
                $opum = Get-CommandFile $voltaBin 'opum.exe', 'opum.cmd', 'opum'
                if ((Get-Answer $opum) -ne $wanted) {
                    $lost = if (-not (Test-Path -LiteralPath $entry)) { $entry } elseif (-not (Test-Path -LiteralPath $command)) { $command }
                    if ($lost) { Write-Host ($text.Missing -f $lost, $repair, $wanted) }
                    else { Write-Host ($text.NoAnswer -f $command, $repair, $wanted) }
                    return Complete-Install 1
                }
                $entry = $null
            }
        }
    } finally {
        Pop-Location
    }

    # Setup runs in the person's folder: Core by its file, which needs no .cmd in
    # between; another tool's Core by the full path found above.
    $global:LASTEXITCODE = -1
    if ($entry) {
        & $node $entry setup @options
    } else {
        # opum may be a .cmd, and cmd.exe would read these characters itself.
        foreach ($option in $options) {
            $value = $option -join ','
            if ($value -cmatch '[^A-Za-z0-9@._/:=+,-]') {
                Write-Host ($text.Unknown -f (Format-Typed $value))
                return Complete-Install 2
            }
        }
        & $opum setup @options
    }
    Complete-Install $global:LASTEXITCODE $false
}
$saved = $env:PATH, $env:NoDefaultCurrentDirectoryInExePath
try { Install-Opum } catch { if (-not $global:LASTEXITCODE) { $global:LASTEXITCODE = 1 }; throw } finally {
    $env:PATH, $env:NoDefaultCurrentDirectoryInExePath = $saved
    Remove-Variable opumSetupArgs -Scope 1 -ErrorAction SilentlyContinue
}
}
