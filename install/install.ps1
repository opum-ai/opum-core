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
        NotInstalled = 'Opum was not installed.'
    }

    # PowerShell turns tasks,context into a list; join it again.
    $options = @($opumSetupArgs | ForEach-Object { $_ -join ',' })
    $redirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected
    $unattended = $redirected -or $options -contains '--yes'

    # Ends with a code. Never exit, which would close the window; without a
    # person, throw, so that the caller sees the failure.
    function Complete-Install([int]$code) {
        $global:LASTEXITCODE = $code
        if ($code -ne 0 -and $unattended) { throw $text.NotInstalled }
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

    # Core's rule for the project folder: the nearest folder with .git below home,
    # or else the start folder. A start in home, above it or in the root of a
    # drive has none. Names are compared, without regard to case.
    function Test-InProject([string]$folder, [string]$start) {
        function Get-Ended([string]$path) { [IO.Path]::GetFullPath($path).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar }
        function Test-Contain([string]$outer, [string]$inner) { (Get-Ended $inner).StartsWith((Get-Ended $outer), [StringComparison]::OrdinalIgnoreCase) }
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

    $wanted = $env:OPUM_VERSION
    if ($wanted -and -not ($wanted -match '^\d{1,9}\.\d{1,9}\.\d{1,9}\z' -and [version]$wanted -ge [version]'1.0.3')) {
        return Show-Stop ($text.BadVersion -f $wanted)
    }

    $node = Find-Program 'node'
    $nodeVersion = if ($node) { "$(& $node --version)".Trim().TrimStart('v') }
    if ("$nodeVersion" -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 22) {
        $first = if ($nodeVersion) { $text.OldNode -f $nodeVersion } else { $text.NoNode }
        $advice = Get-Advice 'OpenJS.NodeJS.LTS' 'https://nodejs.org/en/download'
        return Show-Stop (@($first) + $advice -join "`n")
    }
    if (-not (Find-Program 'git')) {
        $advice = Get-Advice 'Git.Git' 'https://git-scm.com/downloads'
        return Show-Stop (@($text.NoGit) + $advice -join "`n")
    }
    $npm = Find-Program 'npm.cmd'
    $bun = Find-Program 'bun'
    if (-not ($npm -or $bun)) { return Show-Stop $text.NoNpm }
    $processor = "$(& $node -p process.arch)".Trim()
    if ($processor -notin 'x64', 'arm64') { return Show-Stop ($text.Processor -f $processor) }
    if ($redirected -and $options -notcontains '--yes' -and $options -notcontains '--dry-run') {
        return Show-Stop $text.NoTerminal
    }

    # Which tool owns the opum command that is here already, if any.
    $opum = Find-Program 'opum'
    $owner = switch -Regex ($opum) {
        '[\\/]pnpm[\\/]' { 'pnpm'; break }
        '[\\/]yarn[\\/]' { 'yarn'; break }
        '[\\/]volta[\\/]' { 'volta'; break }
        '[\\/]\.bun[\\/]' { 'bun'; break }
    }

    # npm and Bun start from the root of the drive, so that no project's
    # settings are read. The finally block gives the person's folder back.
    $start = (Get-Location -PSProvider FileSystem).ProviderPath
    Push-Location -LiteralPath ([IO.Path]::GetPathRoot($HOME))
    try {
        if ($bun -and (-not $npm -or $owner -eq 'bun')) {
            $manager = $bun
            $name = 'Bun'
            $install = 'add', '-g', '--ignore-scripts'
            $version = "$(& $bun --version)".Trim()
            $bin = "$(& $bun pm bin -g)".Trim()
            $globalDir = if ($env:BUN_INSTALL_GLOBAL_DIR) { $env:BUN_INSTALL_GLOBAL_DIR } else { Join-Path (Split-Path -Parent $bin) 'install/global' }
            $root = Join-Path $globalDir 'node_modules'
            $view = 'info', '@opum-ai/core', 'version'
            $shown = 'bun add -g --ignore-scripts '
        } else {
            $manager = $npm
            $name = 'npm'
            $install = 'install', '-g', '--ignore-scripts'
            $version = "$(& $npm --version)".Trim()
            $root = "$(& $npm root -g)".Trim()
            $view = 'view', '@opum-ai/core', 'version'
            $shown = 'npm.cmd install -g --ignore-scripts '
        }

        if (-not $wanted) {
            $global:LASTEXITCODE = -1
            $wanted = "$(& $manager @view)".Trim()
            # The number goes on a command line, so nothing but a number passes.
            if ($LASTEXITCODE -ne 0 -or $wanted -notmatch '^\d+\.\d+\.\d+\z') {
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
            $installed = if (Test-Path -LiteralPath $manifest) { (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version }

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
                    return Show-Stop ($text.ReadOnly -f $name, $root)
                }
                if ($installed) { Write-Host ($text.Replacing -f $installed, $wanted) }
                else { Write-Host ($text.Installing -f $wanted) }
                $global:LASTEXITCODE = -1
                & $manager @install "@opum-ai/core@$wanted"
                if ($LASTEXITCODE -ne 0) {
                    Write-Host ($text.Failed -f $name)
                    return Complete-Install 1
                }
            }
            $entry = Join-Path $core 'bin/opum.cjs'
        }
    } finally {
        Pop-Location
    }

    # Started by its file, this needs no PATH and no .cmd in between.
    $global:LASTEXITCODE = -1
    if ($entry -and (Test-Path -LiteralPath $entry)) {
        & $node $entry setup @options
    } else {
        & (Find-Program 'opum') setup @options
    }
    Complete-Install $LASTEXITCODE
}
Install-Opum
}
