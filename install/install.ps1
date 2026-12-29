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
        DryRun = "Nothing is changed. The script would run:`n  {0}@opum-ai/core@{1}`n  opum setup`nAfter Core is installed, opum setup --dry-run shows the rest."
        InProject = "{0}'s global folder lies inside the project folder you are in:`n  {1}`nRun the command again from another folder, for example your home folder."
        Stopped = 'The Opum installer stopped with code {0}.'
        Hidden = "{0} is only found inside the folder you are in:`n  {1}`nRun the command again from another folder, for example your home folder."
        NoFolder = "{0} did not name its global folder.`nRun {1} to see why, then run the Opum command again."
        Missing = "This file of Opum Core is missing:`n  {0}`nInstall Core again with:`n  {1}@opum-ai/core@{2}`nThen run the Opum command again."
        BunReadOnly = "Bun can't write to its global folder:`n  {0}`nGive Bun a folder of your own:`n  `$env:BUN_INSTALL = `"`$HOME\bun-global`"`n  `$env:Path = `"`$HOME\bun-global\bin;`$env:Path`"`nSet BUN_INSTALL and add that bin folder to Path in the Windows settings too, so that they stay.`nThen run the Opum command again."
    }

    # PowerShell turns tasks,context into a list; join it again.
    $options = @($opumSetupArgs | ForEach-Object { $_ -join ',' })
    $redirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected
    $unattended = $redirected -or $options -contains '--yes'

    # Ends with a code. Never exit, which would close the window; without a
    # person, throw, so that the caller sees the failure.
    function Complete-Install([int]$code) {
        $global:LASTEXITCODE = $code
        if ($code -ne 0 -and $unattended) { throw ($text.Stopped -f $code) }
    }
    function Show-Stop([string]$message) {
        Write-Host $message
        Write-Host $text.Unchanged
        Complete-Install 1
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
    # console's code page is, and also where there is no console.
    function Read-Program([string]$file, [string]$arguments) {
        $info = New-Object System.Diagnostics.ProcessStartInfo -Property @{
            FileName = $file
            Arguments = $arguments
            UseShellExecute = $false
            RedirectStandardOutput = $true
            StandardOutputEncoding = New-Object System.Text.UTF8Encoding $false
            WorkingDirectory = (Get-Location).ProviderPath
        }
        try {
            $process = [Diagnostics.Process]::Start($info)
            $printed = $process.StandardOutput.ReadToEnd()
            $process.WaitForExit()
        } catch {
            return @{ Code = -1; Text = '' }
        }
        @{ Code = $process.ExitCode; Text = $printed.Trim() }
    }

    # Left out of PATH while this runs: relative folders, the start folder and, by
    # Core's rule, the project's. cmd.exe is told not to look in the current
    # folder. The end of this file puts both settings back.
    $start = (Get-Location -PSProvider FileSystem).ProviderPath
    $kept = @()
    $skipped = @()
    foreach ($entry in ($env:PATH -split [IO.Path]::PathSeparator)) {
        $folder = $entry.Trim('"')
        if (-not $folder) { continue }
        if ((Test-Folder $folder) -and -not (Test-Same $folder $start) -and -not (Test-InProject $folder $start)) { $kept += $entry }
        else { $skipped += $folder }
    }
    $env:PATH = $kept -join [IO.Path]::PathSeparator
    $env:NoDefaultCurrentDirectoryInExePath = '1'

    $wanted = $env:OPUM_VERSION
    if ($wanted -and -not ($wanted -match '^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z' -and [version]$wanted -ge [version]'1.0.3')) {
        return Show-Stop ($text.BadVersion -f $wanted)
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
    if (-not (Find-Program 'git')) {
        $where = Find-Skipped 'git'
        if ($where) { return Show-Stop ($text.Hidden -f 'Git', $where) }
        $advice = Get-Advice 'Git.Git' 'https://git-scm.com/downloads'
        return Show-Stop (@($text.NoGit) + $advice -join "`n")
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
    if ($redirected -and $options -notcontains '--yes' -and $options -notcontains '--dry-run') {
        return Show-Stop $text.NoTerminal
    }

    # npm, Bun and the other tools start from the root of the drive, so that no
    # project's settings are read. The finally block gives the folder back.
    Push-Location -LiteralPath ([IO.Path]::GetPathRoot($HOME))
    try {
        $npmRoot = if ($npm) { Read-Program $npm 'root -g' }

        # Which tool owns the opum command that is here already, if it is not
        # npm's: the one whose own global folder it lies in.
        $opum = Find-Program 'opum'
        $owner = $null
        $here = if ($opum) { Split-Path -Parent $opum }
        if ($here -and -not ($npmRoot -and (Test-Folder $npmRoot.Text) -and (Test-Same $here (Split-Path -Parent $npmRoot.Text)))) {
            $asks = @{ pnpm = 'bin -g'; yarn = 'global bin'; bun = 'pm bin -g' }
            foreach ($tool in 'pnpm', 'yarn', 'bun') {
                $program = Find-Program $tool
                if (-not $program) { continue }
                $answer = Read-Program $program $asks[$tool]
                if ($answer.Code -eq 0 -and (Test-Same $here $answer.Text)) { $owner = $tool; break }
            }
            $volta = if ($env:VOLTA_HOME) { $env:VOLTA_HOME } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Volta' }
            if (-not $owner -and $volta -and (Test-Same $here (Join-Path $volta 'bin'))) { $owner = 'volta' }
        }

        if ($bun -and (-not $npm -or $owner -eq 'bun')) {
            $manager = $bun
            $name = 'Bun'
            $install = 'add', '-g', '--ignore-scripts'
            $version = "$(& $bun --version)".Trim()
            $bin = Read-Program $bun 'pm bin -g'
            $root = ''
            if ($bin.Code -eq 0 -and (Test-Folder $bin.Text)) {
                $globalDir = if ($env:BUN_INSTALL_GLOBAL_DIR) { $env:BUN_INSTALL_GLOBAL_DIR } else { Join-Path (Split-Path -Parent $bin.Text) 'install/global' }
                $root = Join-Path $globalDir 'node_modules'
            }
            $asked = 'bun pm bin -g'
            $view = 'info @opum-ai/core version'
            $shown = 'bun add -g --ignore-scripts '
        } else {
            $manager = $npm
            $name = 'npm'
            $install = 'install', '-g', '--ignore-scripts'
            $version = "$(& $npm --version)".Trim()
            $root = if ($npmRoot.Code -eq 0) { $npmRoot.Text } else { '' }
            $asked = 'npm.cmd root -g'
            $view = 'view @opum-ai/core version'
            $shown = 'npm.cmd install -g --ignore-scripts '
        }
        if ($owner -notin 'pnpm', 'yarn', 'volta' -and -not (Test-Folder $root)) {
            return Show-Stop ($text.NoFolder -f $name, $asked)
        }

        if (-not $wanted) {
            $answer = Read-Program $manager $view
            $wanted = $answer.Text
            # The number goes on a command line, so nothing but a number passes.
            if ($answer.Code -ne 0 -or $wanted -notmatch '^[0-9]+\.[0-9]+\.[0-9]+\z') {
                return Show-Stop ($text.Failed -f $name)
            }
        }

        if ($owner -in 'pnpm', 'yarn', 'volta') {
            # That tool's Core runs setup itself, if it has the command.
            if (-not (@(& $opum --help) -match '^\s+setup\s')) {
                $add = @{ pnpm = 'pnpm add -g '; yarn = 'yarn global add '; volta = 'volta install ' }[$owner]
                return Show-Stop ($text.OtherTool -f "$(& $opum --version)".Trim(), $owner, $add, $wanted)
            }
            $entry = $null
        } else {
            $core = Join-Path $root '@opum-ai/core'
            $manifest = Join-Path $core 'package.json'
            # A manifest that can't be read counts as no install.
            $installed = try { (Get-Content -LiteralPath $manifest -Raw -ErrorAction Stop | ConvertFrom-Json).version } catch { $null }

            if ($options -contains '--dry-run' -and $installed -ne $wanted) {
                Write-Host ($text.DryRun -f $shown, $wanted)
                return Complete-Install 0
            }
            Write-Host ($text.Using -f $name, $version, $manager, $root)
            if ($root -and (Test-InProject $root $start)) { return Show-Stop ($text.InProject -f $name, $root) }
            if ($installed -eq $wanted) {
                Write-Host ($text.Already -f $wanted)
            } else {
                # Try to make a file in the folder, or in the nearest one that exists.
                $folder = $root
                while ($folder -and -not (Test-Path -LiteralPath $folder)) { $folder = Split-Path -Parent $folder }
                try {
                    $probe = Join-Path $folder ".opum-write-test-$PID"
                    [IO.File]::Create($probe).Dispose()
                    [IO.File]::Delete($probe)
                } catch {
                    if ($name -eq 'Bun') { return Show-Stop ($text.BunReadOnly -f $root) }
                    return Show-Stop ($text.ReadOnly -f $name, $root)
                }
                if ($installed) { Write-Host ($text.Replacing -f $installed, $wanted) }
                else { Write-Host ($text.Installing -f $wanted) }
                $global:LASTEXITCODE = -1
                & $manager @install "@opum-ai/core@$wanted"
                if ($global:LASTEXITCODE -ne 0) {
                    Write-Host ($text.Failed -f $name)
                    return Complete-Install 1
                }
            }
            $entry = Join-Path $core 'bin/opum.cjs'
            if (-not (Test-Path -LiteralPath $entry)) {
                Write-Host ($text.Missing -f $entry, $shown, $wanted)
                return Complete-Install 1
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
        & $opum setup @options
    }
    Complete-Install $global:LASTEXITCODE
}
$saved = $env:PATH, $env:NoDefaultCurrentDirectoryInExePath
try { Install-Opum } finally { $env:PATH, $env:NoDefaultCurrentDirectoryInExePath = $saved }
}
