# Installs Opum Core with npm or Bun, then starts opum setup.
#   irm https://opum.ai/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://opum.ai/install.ps1))) --yes
# Everything is inside one block with nothing after its closing brace, so that
# a copy of this file that is cut off runs nothing.
$opumSetupArgs = $args
& {
function Install-Opum {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '')]
    param()
    $ErrorActionPreference = 'Continue'

    # Every text a person reads.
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
        ReadOnly = "{0} can't write to its global folder:`n  {1}`nGive npm a folder of your own:`n  mkdir `"`$HOME\npm-global`"`n  npm.cmd config set prefix `"`$HOME\npm-global`"`n  `$env:Path = `"`$HOME\npm-global;`$env:Path`"`nAdd that folder to Path in the Windows settings too, so that it stays.`nOr install Node.js with a version manager such as nvm or fnm.`nThen run the Opum command again."
        OtherTool = "Opum Core {0} is here already, installed with {1}. Update it with the same tool:`n  {2}@opum-ai/core@{3}`nThen run:`n  opum setup"
        Using = "Using {0} {1} at {2}`nIts global folder is {3}"
        Installing = 'Installing Opum Core {0} ...'
        Replacing = 'Replacing Opum Core {0} with {1} ...'
        Already = 'Opum Core {0} is already installed.'
        Failed = "{0} could not install Opum Core. The message above says why.`nTo try again, run the same command."
        FailedSilently = "{0} could not install Opum Core.`nTo try again, run the same command."
        BadAnswer = "{0} gave an answer this script can't use: `"{1}`". Nothing was changed. Check your npm settings, for example the file .npmrc in your home folder."
        Interrupted = 'The install was stopped. If Opum Core does not start, run the same command again.'
        Unknown = 'opum: unknown option "{0}". Run opum setup --help.'
        NoValue = 'opum: {0} needs a list. Run opum setup --help.'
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
        DryRun = "Nothing is changed. The script would run:`n  {0}@opum-ai/core@{1}`n  opum setup`nAfter Core is installed, opum setup --dry-run shows the rest."
        InProject = "{0}'s global folder lies inside the project folder you are in:`n  {1}`nRun the command again from another folder, for example your home folder."
        Stopped = 'The Opum installer stopped with code {0}.'
        SeeAbove = ' The message above says why.'
        Hidden = "{0} is only found inside the folder you are in:`n  {1}`nRun the command again from another folder, for example your home folder."
        NoFolder = "{0} did not name its global folder.`nRun {1} to see why, then run the Opum command again."
        Missing = "This file of Opum Core is missing:`n  {0}`nInstall Core again with:`n  {1}@opum-ai/core@{2}`nThen run the Opum command again."
        NoAnswer = "The command of Opum Core does not answer:`n  {0}`nInstall Core again with:`n  {1}@opum-ai/core@{2}`nThen run this script again."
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
    function Find-Program([string]$name) {
        Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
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

    # Core's rule for the project folder: the nearest folder with .git below home,
    # or else the start folder. A start in home, above it or in the root of a
    # drive has none. Names are compared, without regard to case.
    function Test-InProject([string]$folder, [string]$start) {
        $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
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
    # its error output is kept too, and it is ended at the limit.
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
            $printed = $process.StandardOutput.ReadToEndAsync()
            $errors = if ($limit -gt 0) { $process.StandardError.ReadToEndAsync() }
            if (-not $process.WaitForExit($limit)) {
                # With its own children: npm.cmd runs npm in a node of its own.
                if ($env:SystemRoot) { & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /T /F /PID $process.Id *> $null }
                else { $process.Kill() }
                return @{ Code = -1; Text = ''; Errors = '' }
            }
            @{ Code = $process.ExitCode; Text = $printed.Result.Trim(); Errors = if ($errors) { $errors.Result.Trim() } }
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
    # The opum in a folder, by its full path.
    function Get-CommandFile([string]$folder, [string[]]$files) {
        if (-not $folder) { return }
        $found = $files | ForEach-Object { Join-Path $folder $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        if ($found) { $found } else { Join-Path $folder $files[0] }
    }

    # What was typed, as it is shown: no control characters, at most 40.
    function Format-Typed([string]$typed) {
        $shown = $typed -replace '\p{C}'
        if ($shown.Length -gt 40) { $shown.Substring(0, 40) } else { $shown }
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
    $kept = @()
    $skipped = @()
    foreach ($entry in ($env:PATH -split [IO.Path]::PathSeparator)) {
        $folder = $entry.Trim('"')
        if (-not $folder) { continue }
        $out = -not (Test-Folder $folder) -or (Test-Same $folder $start) -or (Test-InProject $folder $start)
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
    Push-Location -LiteralPath ([IO.Path]::GetPathRoot($HOME))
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
        $nodeVersion = if ($node) { "$(& $node --version)".Trim().TrimStart('v') }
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
                $answer = Read-Program $program $asks[$tool]
                if ($answer.Code -eq 0 -and (Test-Same $here $answer.Text)) { $owner = $tool; break }
            }
            if (-not $owner -and $voltaBin -and (Test-Same $here $voltaBin)) { $owner = 'volta' }
        }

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
            else { Join-Path $(if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }) '.bun' }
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
            $install = 'install', '-g', '--ignore-scripts', '--fetch-timeout=120000', '--fetch-retries=1'
            $version = "$(& $npm --version)".Trim()
            $root = if ($npmRoot.Code -eq 0) { $npmRoot.Text } else { '' }
            $commandFolder = if (Test-Folder $root) { Split-Path -Parent $root }
            $commandFiles = @('opum.cmd')
            $asked = 'npm.cmd root -g'
            $view = 'view @opum-ai/core version --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=500 --fetch-timeout=7000'
            $shown = 'npm.cmd install -g --ignore-scripts '
        }
        if ($owner -notin 'pnpm', 'yarn', 'volta' -and -not (Test-Folder $root)) {
            return Show-Stop ($text.NoFolder -f $name, $asked)
        }

        $core = if ($root) { Join-Path $root '@opum-ai/core' }
        if ($owner -in 'pnpm', 'yarn', 'volta') {
            $has = "$(& $opum --version)".Trim()
            # That tool's Core runs setup itself, if it has the command.
            $ready = "$(& $opum setup --help)" -cmatch '^Usage: opum setup'
            $installed = $null
        } else {
            # A manifest that can't be read, or a Core without its command file, counts as no install.
            $entry = Join-Path $core 'bin/opum.cjs'
            $installed = try { (Get-Content -LiteralPath (Join-Path $core 'package.json') -Raw -ErrorAction Stop | ConvertFrom-Json).version } catch { $null }
            if ($root -and (Test-InProject $root $start)) {
                Write-Host ($text.Using -f $name, $version, $manager, $root)
                return Show-Stop ($text.InProject -f $name, $root)
            }
            # Installed means: the files are there and the command answers.
            if ($installed) {
                $installed = if (Test-Path -LiteralPath $entry) { Get-Answer (Get-CommandFile $commandFolder $commandFiles) }
                $broken = -not $installed
            }
            # A dry run without Core prints only what the script would run.
            if ($installed -or $options -notcontains '--dry-run') { Write-Host ($text.Using -f $name, $version, $manager, $root) }
        }

        # Only npm's folder is tried: make a file in it, or in the nearest one that
        # exists. A Core that may be current is not refused before its version is known.
        $readOnly = $false
        if ($name -eq 'npm' -and $owner -notin 'pnpm', 'yarn', 'volta' -and -not ($wanted -and $installed -eq $wanted)) {
            $folder = $root
            while ($folder -and -not (Test-Path -LiteralPath $folder)) { $folder = Split-Path -Parent $folder }
            try {
                $probe = Join-Path $folder ".opum-write-test-$PID"
                [IO.File]::Create($probe).Dispose()
                [IO.File]::Delete($probe)
            } catch {
                $readOnly = $true
            }
            if ($readOnly -and (-not $installed -or $wanted)) { return Show-Stop ($text.ReadOnly -f $name, $root) }
        }

        if (-not $wanted -and -not $ready) {
            if ($name -eq 'Bun') {
                # Bun asks a registry only from a folder with a package.json: our own, removed again.
                $temporary = Join-Path ([IO.Path]::GetTempPath()) "opum-$PID-$(Get-Random)"
                try {
                    $null = [IO.Directory]::CreateDirectory($temporary)
                    [IO.File]::WriteAllText((Join-Path $temporary 'package.json'), '{}')
                    $answer = Read-Program $manager $view -limit 15000 -folder $temporary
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
                $shortened = $wanted -replace '\p{C}', ' '
                if ($shortened.Length -gt 80) { $shortened = $shortened.Substring(0, 80) }
                Write-Host ($text.BadAnswer -f $name, $shortened)
                return Complete-Install 1
            }
        }

        if ($owner -in 'pnpm', 'yarn', 'volta') {
            if (-not $ready) {
                $add = @{ pnpm = 'pnpm add -g '; yarn = 'yarn global add '; volta = 'volta install ' }[$owner]
                return Show-Stop ($text.OtherTool -f $has, $owner, $add, $wanted)
            }
        } elseif ($readOnly -and $installed -ne $wanted) {
            return Show-Stop ($text.ReadOnly -f $name, $root)
        } elseif ($options -contains '--dry-run' -and $installed -ne $wanted) {
            Write-Host ($text.DryRun -f $shown, $wanted)
            return Complete-Install 0
        }
        if ($redirected -and $options -notcontains '--yes' -and $options -notcontains '--dry-run') {
            return Show-Stop $text.NoTerminal
        }

        if ($owner -in 'pnpm', 'yarn', 'volta') {
            Write-Host ($text.Already -f $has)
            $entry = $null
        } else {
            if ($installed -eq $wanted) {
                Write-Host ($text.Already -f $wanted)
            } else {
                if ($installed) { Write-Host ($text.Replacing -f $installed, $wanted) }
                else { Write-Host ($text.Installing -f $wanted) }
                # Bun restores a lost file of the same version only when forced.
                if ($broken -and $name -eq 'Bun') { $install = $install + '--force' }
                $global:LASTEXITCODE = -1
                # Ctrl-C ends this script here; the finally block still says what repairs it.
                $installing = $true
                try {
                    & $manager @install "@opum-ai/core@$wanted"
                    $installing = $false
                } finally {
                    if ($installing) { Write-Host $text.Interrupted }
                }
                if ($global:LASTEXITCODE -ne 0) {
                    Write-Host ($text.Failed -f $name)
                    return Complete-Install 1
                }
            }
            # Asked again after npm or Bun has said it worked. Volta keeps what npm
            # installs elsewhere; then its own opum is the one.
            $command = if ($installed -ne $wanted) { Get-CommandFile $commandFolder $commandFiles }
            if ($installed -ne $wanted -and -not ((Test-Path -LiteralPath $entry) -and (Get-Answer $command) -eq $wanted)) {
                $opum = Get-CommandFile $voltaBin 'opum.exe', 'opum.cmd', 'opum'
                if ((Get-Answer $opum) -ne $wanted) {
                    $lost = if (-not (Test-Path -LiteralPath $entry)) { $entry } elseif (-not (Test-Path -LiteralPath $command)) { $command }
                    if ($lost) { Write-Host ($text.Missing -f $lost, $shown, $wanted) }
                    else { Write-Host ($text.NoAnswer -f $command, $shown, $wanted) }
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
try { Install-Opum } finally { $env:PATH, $env:NoDefaultCurrentDirectoryInExePath = $saved }
}
