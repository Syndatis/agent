<#
Syndatis Agent installer for Windows, for the current user (no administrator rights).

  irm https://syndatis.github.io/agent/install.ps1 | iex
  iex "& { $(irm https://syndatis.github.io/agent/install.ps1) } -NoDesktop"

It clones the repository, installs and builds it, starts the server on
http://127.0.0.1:4040 through a scheduled task that runs at logon, creates an
API key, puts syndatis-cli (and syndatis-desktop, when it can build the desktop
app) in %LOCALAPPDATA%\SyndatisAgent\bin on your PATH, and prints what to do
next. Running it again updates the installation. -Uninstall removes the task,
the commands and the Start menu entry, and keeps the checkout and your data.

Native Windows support is newer and less tested than Linux.

Parameters (each also as an environment variable):
  -Dir DIR      where the checkout goes   SYNDATIS_DIR     (%LOCALAPPDATA%\SyndatisAgent\app)
  -BinDir DIR   where the commands go     SYNDATIS_BIN_DIR (%LOCALAPPDATA%\SyndatisAgent\bin)
  -Port PORT    the server's port         SYNDATIS_PORT    (4040)
  -Ref BRANCH   the branch to install     SYNDATIS_REF     (main)
  -NoService    do not register or start the server task
  -NoDesktop    do not build the desktop app
  -Desktop      build the desktop app, and fail if it cannot be built
  -Uninstall    remove the task, the commands and the Start menu entry
SYNDATIS_REPO sets the repository to clone.
#>
param(
    [string]$Dir = $(if ($env:SYNDATIS_DIR) { $env:SYNDATIS_DIR } else { Join-Path $env:LOCALAPPDATA 'SyndatisAgent\app' }),
    [string]$BinDir = $(if ($env:SYNDATIS_BIN_DIR) { $env:SYNDATIS_BIN_DIR } else { Join-Path $env:LOCALAPPDATA 'SyndatisAgent\bin' }),
    [int]$Port = $(if ($env:SYNDATIS_PORT) { [int]$env:SYNDATIS_PORT } else { 4040 }),
    [string]$Ref = $(if ($env:SYNDATIS_REF) { $env:SYNDATIS_REF } else { 'main' }),
    [switch]$NoService,
    [switch]$NoDesktop,
    [switch]$Desktop,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo = if ($env:SYNDATIS_REPO) { $env:SYNDATIS_REPO } else { 'https://github.com/Syndatis/agent.git' }
$Home_ = Join-Path $env:LOCALAPPDATA 'SyndatisAgent'
$TaskName = 'Syndatis Agent server'
$ServerLauncher = Join-Path $Home_ 'start-server.ps1'
$LogDir = Join-Path $Home_ 'logs'
$StartMenuLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Syndatis Agent.lnk'
$StartupLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\Syndatis Agent server.lnk'
$UserEnv = Join-Path $env:USERPROFILE '.synagent\.env'
$ServerMain = Join-Path $Dir 'packages\server\dist\src\server\main.js'

function Step([string]$Text) { Write-Host ''; Write-Host "==> $Text" -ForegroundColor Cyan }
function Say([string]$Text) { Write-Host $Text }
function Warn([string]$Text) { Write-Host "warning: $Text" -ForegroundColor Yellow }
# throw, not exit: under `irm | iex`, exit would close the user's window.
function Fail([string]$Text) { throw "Syndatis Agent installer: $Text" }

function Invoke-Native([string]$File, [string[]]$Arguments) {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) { Fail "'$File $($Arguments -join ' ')' failed (exit code $LASTEXITCODE)." }
}

function Invoke-Pnpm([string[]]$Arguments) {
    $pre = @($script:PnpmCommand | Select-Object -Skip 1)
    & $script:PnpmCommand[0] @pre @Arguments
    if ($LASTEXITCODE -ne 0) { Fail "pnpm $($Arguments -join ' ') failed (exit code $LASTEXITCODE)." }
}

function Get-PnpmOutput([string[]]$Arguments) {
    $pre = @($script:PnpmCommand | Select-Object -Skip 1)
    $out = & $script:PnpmCommand[0] @pre @Arguments
    if ($LASTEXITCODE -ne 0) { Fail "pnpm $($Arguments -join ' ') failed (exit code $LASTEXITCODE)." }
    return $out
}

function Test-Health {
    try {
        $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 3
        return $true
    } catch { return $false }
}

function Get-RandomHex([int]$Bytes) {
    $buffer = New-Object byte[] $Bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    return ($buffer | ForEach-Object { $_.ToString('x2') }) -join ''
}

# Dotenv files are UTF-8 without a byte-order mark: a BOM would become part of the first key.
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

# Set KEY=value in a dotenv file, keeping its other lines.
function Set-EnvLine([string]$File, [string]$Key, [string]$Value) {
    $lines = @()
    if (Test-Path -LiteralPath $File) { $lines = @([IO.File]::ReadAllLines($File) | Where-Object { $_ -notmatch "^$Key=" }) }
    $lines += "$Key=$Value"
    [IO.File]::WriteAllLines($File, [string[]]$lines, $Utf8NoBom)
}

function Get-EnvLine([string]$File, [string]$Key) {
    if (-not (Test-Path -LiteralPath $File)) { return '' }
    $line = [IO.File]::ReadAllLines($File) | Where-Object { $_ -match "^$Key=" } | Select-Object -Last 1
    if ($line) { return $line.Substring($Key.Length + 1) } else { return '' }
}

# A string as a single-quoted PowerShell literal.
function ConvertTo-PsLiteral([string]$Text) { return "'" + $Text.Replace("'", "''") + "'" }

function Stop-OwnServer {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ServerMain) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Test-VcTools {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere)) { return $false }
    $path = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    return [bool]$path
}

function Test-Python {
    foreach ($candidate in @('python', 'py')) {
        if (Get-Command $candidate -ErrorAction SilentlyContinue) {
            # The Microsoft Store's python.exe stub prints nothing useful and fails.
            try { $version = & $candidate --version 2>$null } catch { continue }
            if ($LASTEXITCODE -eq 0 -and "$version" -match 'Python 3') { return $true }
        }
    }
    return $false
}

function Test-Prerequisites {
    Step 'Checking prerequisites'
    $missing = @()
    $git = Get-Command git -ErrorAction SilentlyContinue
    if ($git) {
        $gitVersion = (& git --version) -replace '^git version ', ''
        if ($gitVersion -match '^(\d+)\.(\d+)') {
            if ([int]$Matches[1] -lt 2 -or ([int]$Matches[1] -eq 2 -and [int]$Matches[2] -lt 29)) {
                Fail "git $gitVersion is too old: the repository uses SHA-256 object ids, which need git 2.29 or newer."
            }
        }
        $sh = Join-Path (Split-Path (Split-Path $git.Source)) 'bin\sh.exe'
        if (-not (Test-Path -LiteralPath $sh)) {
            Warn "no sh.exe beside git ($sh). Agents run shell commands through Git for Windows' sh.exe; set SYNDATIS_SH if yours is elsewhere."
        }
    } else { $missing += 'Git for Windows:  winget install --id Git.Git -e' }
    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($node) {
        $script:Node = $node.Source
        $nodeVersion = & $script:Node -p 'process.versions.node'
        $major = [int]($nodeVersion.Split('.')[0])
        if ($major -lt 22 -or $major -gt 26) { Fail "Node.js $nodeVersion found; Syndatis Agent needs Node.js 22 to 26 (winget install --id OpenJS.NodeJS.LTS -e)." }
    } else { $missing += 'Node.js 22 to 26:  winget install --id OpenJS.NodeJS.LTS -e' }
    # Native modules (sqlite3, tree-sitter) build with node-gyp.
    if (-not (Test-Python)) { $missing += 'Python 3:  winget install --id Python.Python.3.12 -e' }
    if (-not (Test-VcTools)) {
        $missing += 'Visual Studio C++ build tools:  winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"'
    }
    if ($missing.Count -gt 0) {
        Say 'Missing:'
        $missing | ForEach-Object { Say "  $_" }
        Fail 'install them, open a new PowerShell window, and run the installer again.'
    }
    Say "git $gitVersion, Node.js $nodeVersion, Python 3, C++ build tools: ok"
}

function Get-Code {
    if (Test-Path -LiteralPath (Join-Path $Dir '.git')) {
        Step "Updating $Dir"
        Invoke-Native git @('-C', $Dir, 'fetch', '--quiet', 'origin', $Ref)
        Invoke-Native git @('-C', $Dir, 'checkout', '--quiet', $Ref)
        & git -C $Dir merge --ff-only --quiet FETCH_HEAD
        if ($LASTEXITCODE -ne 0) { Fail "$Dir has local commits or changes that block a fast-forward; resolve them and run the installer again." }
    } elseif ((Test-Path -LiteralPath $Dir) -and (Get-ChildItem -LiteralPath $Dir -Force | Select-Object -First 1)) {
        Fail "$Dir exists and is not a Syndatis Agent checkout; choose another -Dir."
    } else {
        Step "Cloning $Repo into $Dir"
        New-Item -ItemType Directory -Force -Path (Split-Path $Dir) | Out-Null
        Invoke-Native git @('clone', '--quiet', '--branch', $Ref, $Repo, $Dir)
    }
}

function Select-Pnpm {
    $manifest = Get-Content -Raw -LiteralPath (Join-Path $Dir 'package.json') | ConvertFrom-Json
    $script:PnpmVersion = ($manifest.packageManager -split '@')[1] -split '\+' | Select-Object -First 1
    $env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
    # An older corepack runs pnpm through v8-compile-cache, which cannot run the
    # dynamic import() in pnpm 11's entry file.
    $env:DISABLE_V8_COMPILE_CACHE = '1'
    if (Get-Command corepack -ErrorAction SilentlyContinue) {
        $script:PnpmCommand = @('corepack', "pnpm@$($script:PnpmVersion)")
    } elseif ((Get-Command pnpm -ErrorAction SilentlyContinue) -and ((& pnpm --version) -eq $script:PnpmVersion)) {
        $script:PnpmCommand = @('pnpm')
    } else {
        $script:PnpmCommand = @('npx', '--yes', "pnpm@$($script:PnpmVersion)")
    }
}

function Build-Harness {
    Select-Pnpm
    Push-Location -LiteralPath $Dir
    try {
        Step "Installing dependencies (pnpm $($script:PnpmVersion))"
        Invoke-Pnpm @('install', '--frozen-lockfile')
        Step 'Building'
        Invoke-Pnpm @('build')
        Invoke-Pnpm @('desktop:web:build')
    } finally { Pop-Location }
}

function Set-ServerConfig {
    Step 'Configuring the server'
    $serverEnv = Join-Path $Dir 'packages\server\.env'
    if (-not (Get-EnvLine $serverEnv 'SESSION_SECRET')) {
        Set-EnvLine $serverEnv 'SESSION_SECRET' (Get-RandomHex 32)
        Say "Session secret written to $serverEnv"
    }
    Set-EnvLine $serverEnv 'HOST' '127.0.0.1'
    Set-EnvLine $serverEnv 'PORT' "$Port"
    New-Item -ItemType Directory -Force -Path (Split-Path $UserEnv) | Out-Null
    $script:ApiKey = Get-EnvLine $UserEnv 'SYNDATIS_API_KEY'
    if (-not $script:ApiKey) {
        Push-Location -LiteralPath $Dir
        try {
            $out = Get-PnpmOutput @('--filter', '@syndatis-agent/server', 'exec', 'tsx', 'scripts/generate_api_key.ts', 'syndatis installer')
        } finally { Pop-Location }
        $line = @($out) | Where-Object { $_ -match '^Generated API Key: ' } | Select-Object -Last 1
        if (-not $line) { Fail 'could not create an API key.' }
        $script:ApiKey = $line -replace '^Generated API Key: ', ''
        Set-EnvLine $UserEnv 'SYNDATIS_API_KEY' $script:ApiKey
        Say "API key created and saved in $UserEnv"
    }
}

function Add-ToUserPath([string]$Folder) {
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($current) { $parts = $current.Split(';') | Where-Object { $_ } }
    if ($parts -notcontains $Folder) {
        [Environment]::SetEnvironmentVariable('Path', (($parts + $Folder) -join ';'), 'User')
        $script:PathChanged = $true
    }
    if (($env:Path.Split(';')) -notcontains $Folder) { $env:Path = "$env:Path;$Folder" }
}

function Install-Cli {
    Step "Installing syndatis-cli into $BinDir"
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    $cli = Join-Path $Dir 'packages\cli\dist\index.js'
    $shim = @(
        '@echo off',
        'setlocal',
        "if not defined SYNDATIS_SERVER_URL set `"SYNDATIS_SERVER_URL=http://127.0.0.1:$Port`"",
        "`"$($script:Node)`" `"$cli`" %*"
    )
    Set-Content -LiteralPath (Join-Path $BinDir 'syndatis-cli.cmd') -Value $shim -Encoding Default
    Add-ToUserPath $BinDir
}

function New-Shortcut([string]$Path, [string]$Target, [string]$Arguments, [int]$WindowStyle, [string]$Icon) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($Path)
    $link.TargetPath = $Target
    $link.Arguments = $Arguments
    $link.WindowStyle = $WindowStyle
    if ($Icon) { $link.IconLocation = $Icon }
    $link.Save()
}

function Install-Service {
    Step "Registering the server to start at logon"
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    $launcher = @(
        '# Starts the Syndatis Agent server hidden; the installer wrote this file.',
        ("`$p = Start-Process -FilePath {0} -ArgumentList {1} -WorkingDirectory {2} -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput {3} -RedirectStandardError {4}" -f `
            (ConvertTo-PsLiteral $script:Node), (ConvertTo-PsLiteral "`"$ServerMain`""), (ConvertTo-PsLiteral (Join-Path $Dir 'packages\server')),
            (ConvertTo-PsLiteral (Join-Path $LogDir 'server.log')), (ConvertTo-PsLiteral (Join-Path $LogDir 'server.err.log'))),
        'exit $p.ExitCode'
    )
    Set-Content -LiteralPath $ServerLauncher -Value $launcher -Encoding UTF8
    $arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ServerLauncher`""
    $script:ServiceKind = 'task'
    try {
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
        $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "Syndatis Agent server on 127.0.0.1:$Port" -Force | Out-Null
    } catch {
        # Some machines refuse scheduled tasks to standard users: start at logon from the Startup folder.
        Warn "could not register a scheduled task ($($_.Exception.Message)); using a Startup folder shortcut instead."
        New-Shortcut $StartupLink 'powershell.exe' $arguments 7 ''
        $script:ServiceKind = 'startup'
    }
    if (-not (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ServerMain) }) -and (Test-Health)) {
        Warn "something else already answers on port $Port, so the server was not started."
        $script:ServiceState = "registered, not started: port $Port is in use"
        return
    }
    Stop-OwnServer
    if ($script:ServiceKind -eq 'task') {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-ScheduledTask -TaskName $TaskName
    } else {
        Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -WindowStyle Hidden
    }
    $deadline = (Get-Date).AddSeconds(90)
    while (-not (Test-Health)) {
        if ((Get-Date) -gt $deadline) { Fail "the server did not answer on port $Port; see $LogDir\server.err.log" }
        Start-Sleep -Seconds 1
    }
    $script:ServiceState = if ($script:ServiceKind -eq 'task') { "running; the scheduled task '$TaskName' starts it at logon" } else { 'running; a Startup folder shortcut starts it at logon' }
}

function Test-DesktopReady {
    $cargoHome = Join-Path $env:USERPROFILE '.cargo\bin'
    if ((Test-Path -LiteralPath (Join-Path $cargoHome 'cargo.exe')) -and (($env:Path.Split(';')) -notcontains $cargoHome)) { $env:Path = "$env:Path;$cargoHome" }
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { $script:DesktopReason = 'no Rust toolchain (install it from https://rustup.rs)'; return $false }
    return $true
}

function Install-Desktop {
    $script:DesktopState = 'not built'
    if ($NoDesktop) { $script:DesktopState = 'skipped (-NoDesktop)'; return }
    if (-not (Test-DesktopReady)) {
        if ($Desktop) { Fail "cannot build the desktop app: $($script:DesktopReason)." }
        $script:DesktopState = "skipped: $($script:DesktopReason)"
        Say ''
        Say "The desktop app was not built: $($script:DesktopReason)."
        Say "Then run the installer again with -Desktop. The web app at http://127.0.0.1:$Port works without it."
        return
    }
    Step 'Building the desktop app (the first build takes several minutes)'
    # The frontend was built above, and the build hook would call a pnpm that may not be on PATH.
    $noHook = Join-Path $Home_ 'tauri-no-build-hook.json'
    Set-Content -LiteralPath $noHook -Value '{"build":{"beforeBuildCommand":""}}' -Encoding ASCII
    Push-Location -LiteralPath (Join-Path $Dir 'packages\desktop')
    try {
        Invoke-Pnpm @('exec', 'tauri', 'build', '--no-bundle', '--config', $noHook)
    } catch {
        if ($Desktop) { throw }
        Warn "the desktop build failed; the web app at http://127.0.0.1:$Port works without it."
        $script:DesktopState = 'build failed'
        return
    } finally { Pop-Location }
    $exe = Join-Path $Dir 'packages\desktop\src-tauri\target\release\syndatis-desktop-spike.exe'
    if (-not (Test-Path -LiteralPath $exe)) { Fail "the desktop build finished without $exe." }
    $launcher = Join-Path $BinDir 'syndatis-desktop.cmd'
    Set-Content -LiteralPath $launcher -Encoding Default -Value @(
        '@echo off',
        'setlocal',
        'rem Joins the server the installer set up, signed in with the installer''s API key.',
        'for /f "usebackq tokens=1,* delims==" %%a in ("%USERPROFILE%\.synagent\.env") do if "%%a"=="SYNDATIS_API_KEY" set "INSTALLER_KEY=%%b"',
        "if not defined SYNDATIS_SERVER_URL set `"SYNDATIS_SERVER_URL=http://127.0.0.1:$Port`"",
        'if not defined SYNDATIS_SERVER_TOKEN set "SYNDATIS_SERVER_TOKEN=%INSTALLER_KEY%"',
        "start `"`" `"$exe`" %*"
    )
    New-Shortcut $StartMenuLink $env:ComSpec "/c `"$launcher`"" 7 "$exe,0"
    $script:DesktopState = 'syndatis-desktop, and Syndatis Agent in the Start menu'
}

function Remove-Installation {
    Step "Removing Syndatis Agent's server task and commands"
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Stop-OwnServer
    foreach ($file in @($StartupLink, $StartMenuLink, $ServerLauncher, (Join-Path $BinDir 'syndatis-cli.cmd'), (Join-Path $BinDir 'syndatis-desktop.cmd'))) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($current) {
        $kept = $current.Split(';') | Where-Object { $_ -and $_ -ne $BinDir }
        [Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'User')
    }
    Say "Removed. Left in place: the checkout ($Dir) and your data ($env:USERPROFILE\.synagent). Delete them to remove everything."
}

function Write-Summary {
    $manage = if ($script:ServiceKind -eq 'task') { "Start-ScheduledTask / Stop-ScheduledTask -TaskName '$TaskName'" } else { "the shortcut in your Startup folder" }
    Write-Host ''
    Write-Host 'Syndatis Agent is installed.' -ForegroundColor Green
    Say ''
    Say "  Server    http://127.0.0.1:$Port, $($script:ServiceState)"
    Say "  API key   $($script:ApiKey)"
    Say "            (saved in $UserEnv; the web app asks for it once)"
    Say '  CLI       syndatis-cli'
    Say "  Desktop   $($script:DesktopState)"
    Say ''
    Say 'Next:'
    Say "  1. Open http://127.0.0.1:$Port and enter the API key (or run syndatis-desktop)."
    Say '  2. Add a model: Connection Editor in the app, or: syndatis-cli connections add'
    Say '  3. Start a chat: New Chat in the app, or: syndatis-cli session'
    Say ''
    Say "The server:  $manage"
    Say "Its log:     $LogDir"
    Say 'Update:      run this installer again'
    Say 'Remove:      run it with -Uninstall'
    if ($script:PathChanged) { Say ''; Say "$BinDir was added to your PATH: open a new terminal to use syndatis-cli." }
}

if ([Environment]::OSVersion.Platform -ne 'Win32NT') { Fail 'this installer is for Windows; on Linux use install.sh.' }
if ($Uninstall) { Remove-Installation; return }

$script:ServiceState = 'not started at logon (-NoService)'
$script:ServiceKind = 'none'
$script:PathChanged = $false
Test-Prerequisites
Get-Code
Build-Harness
Set-ServerConfig
Install-Cli
if (-not $NoService) { Install-Service }
Install-Desktop
Write-Summary
