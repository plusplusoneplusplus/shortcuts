<#
.SYNOPSIS
    Runs `coc serve` in a rebuild-restart loop.
    Hit POST /api/admin/restart from any browser/node to trigger a rebuild + restart.

.DESCRIPTION
    1. Builds all coc packages (forge → coc) and npm-links them.
    2. Starts `coc serve --no-open`.
    3. When the server exits with code 75 (restart requested), loops back to step 1.
    4. Any other exit code (0 = clean shutdown, Ctrl+C, etc.) stops the loop.

.PARAMETER Port
    Port to serve on in non-tunnel mode (default: 4000). Cannot be used with
    -TunnelId; configure tunnel ports with config-devtunnel.ps1 instead.

.PARAMETER SkipInitialBuild
    Skip the first build (useful when you've just built manually).

.PARAMETER Prebuild
    Build only the Rust addon and helpers, then exit, without touching dist or
    starting a server. Run it while the old server is still serving and restart
    only if it exits 0. Binaries are staged and published by the next build, after
    the old server has stopped, so nothing is replaced under a running server.

.PARAMETER LogFile
    Path to a log file. When set, all output is written to this file with timestamps
    (in addition to the console). The file is rotated when it exceeds 10 MB.
    Used by Manage-CoCService.ps1 when running as a scheduled task.

.PARAMETER TunnelId
    Host the configured Microsoft Dev Tunnel for the CoC server using this
    stable tunnel ID. The HTTP port is read from the tunnel binding created by
    config-devtunnel.ps1.

.PARAMETER BindAddress
    Network address that `coc serve` binds to (default: 127.0.0.1). Use
    0.0.0.0 to expose the server on all interfaces. Note: PowerShell reserves
    `$Host` as an automatic variable, so this parameter is named -BindAddress.

.EXAMPLE
    .\scripts\coc-serve-loop.ps1
    .\scripts\coc-serve-loop.ps1 -Port 8080
    .\scripts\coc-serve-loop.ps1 -BindAddress 0.0.0.0
    .\scripts\config-devtunnel.ps1 -TunnelId my-remote-coc
    .\scripts\coc-serve-loop.ps1 -TunnelId my-remote-coc
    .\scripts\coc-serve-loop.ps1 -SkipInitialBuild
    .\scripts\coc-serve-loop.ps1 -LogFile "$env:USERPROFILE\.coc\logs\coc-service.log"
#>
param(
    [int]$Port = 4000,
    [switch]$SkipInitialBuild,
    [switch]$Prebuild,
    [string]$LogFile = '',
    [string]$TunnelId = '',
    [string]$BindAddress = '127.0.0.1'
)

$RESTART_EXIT_CODE = 75
$LOG_MAX_BYTES     = 10MB

# Seconds to wait for `devtunnel host` to publish a public URL before treating the
# tunnel as failed. Override with COC_DEVTUNNEL_URL_TIMEOUT (positive integer).
$DEVTUNNEL_URL_TIMEOUT = 30
if ($env:COC_DEVTUNNEL_URL_TIMEOUT -match '^[1-9][0-9]*$') {
    $DEVTUNNEL_URL_TIMEOUT = [int]$env:COC_DEVTUNNEL_URL_TIMEOUT
}

. (Join-Path $PSScriptRoot 'devtunnel-utils.ps1')

$portWasProvided = $PSBoundParameters.ContainsKey('Port')
if (-not [string]::IsNullOrWhiteSpace($TunnelId) -and $portWasProvided) {
    Write-Error '-Port cannot be used with -TunnelId. Configure the tunnel port with config-devtunnel.ps1, then start the loop with only -TunnelId.'
    exit 2
}

$repoRoot = Split-Path -Parent $PSScriptRoot

# If invoked from repo root, use that instead
if (Test-Path (Join-Path $PWD 'packages\coc')) {
    $repoRoot = $PWD.Path
}

# ── Logging helpers ────────────────────────────────────────────────────────────

function Write-Log {
    param([string]$Message, [ConsoleColor]$Color = [ConsoleColor]::White)
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
    Write-Host $line -ForegroundColor $Color
    if ($Script:LogFile) {
        try { Add-Content -Path $Script:LogFile -Value $line -Encoding UTF8 } catch {}
    }
}

function Invoke-LogRotation {
    if (-not $Script:LogFile -or -not (Test-Path $Script:LogFile)) { return }
    $size = (Get-Item $Script:LogFile).Length
    if ($size -le $LOG_MAX_BYTES) { return }

    $backup = "$Script:LogFile.1"
    if (Test-Path $backup) { Remove-Item $backup -Force -ErrorAction SilentlyContinue }
    Rename-Item $Script:LogFile $backup -Force -ErrorAction SilentlyContinue
    Write-Log "Log rotated (previous: $([math]::Round($size / 1MB, 1)) MB → $backup)" -Color Yellow
}

# ── Dev Tunnel host process ────────────────────────────────────────────────────

function Resolve-DevTunnelCommand {
    $command = Get-Command devtunnel -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $localExe = Join-Path $env:USERPROFILE '.coc\bin\devtunnel.exe'
    if (Test-Path $localExe) { return $localExe }

    return $null
}

function Test-DevTunnelUrlMatchesPort {
    param(
        [Parameter(Mandatory)][string]$Url,
        [Parameter(Mandatory)][int]$Port
    )

    try {
        $uri = [Uri]$Url
    } catch {
        return $false
    }

    if ($uri.Port -eq $Port) {
        return $true
    }

    return $uri.Host -match "(^|[-.])$([regex]::Escape([string]$Port))([-.]|$)"
}

function Select-DevTunnelUrl {
    param(
        [string]$Text,
        [Parameter(Mandatory)][int]$Port
    )

    if ([string]::IsNullOrWhiteSpace($Text)) {
        return $null
    }

    $urlMatches = [regex]::Matches($Text, 'https://[^\s,]+devtunnels\.ms[^\s,]*')
    if ($urlMatches.Count -eq 0) {
        return $null
    }

    $urls = @($urlMatches | ForEach-Object { $_.Value.TrimEnd('.', ';', ')', ']') })
    foreach ($candidate in $urls) {
        if (Test-DevTunnelUrlMatchesPort -Url $candidate -Port $Port) {
            return $candidate
        }
    }

    return $urls[0]
}

function Start-DevTunnel {
    param(
        [Parameter(Mandatory)][string]$TunnelId,
        [Parameter(Mandatory)][int]$Port
    )

    $devTunnelCommand = Resolve-DevTunnelCommand
    if (-not $devTunnelCommand) {
        Write-Log 'devtunnel CLI not found. Run .\scripts\config-devtunnel.ps1 before starting the service with -TunnelId.' -Color Yellow
        return $null
    }

    $safeId = ($TunnelId -replace '[^A-Za-z0-9_.-]', '_')
    $stdoutPath = Join-Path ([IO.Path]::GetTempPath()) "coc-devtunnel-$safeId.out.log"
    $stderrPath = Join-Path ([IO.Path]::GetTempPath()) "coc-devtunnel-$safeId.err.log"
    Remove-Item $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue

    $startArgs = @{
        FilePath               = $devTunnelCommand
        ArgumentList           = @('host', $TunnelId)
        PassThru               = $true
        RedirectStandardOutput = $stdoutPath
        RedirectStandardError  = $stderrPath
        ErrorAction            = 'Stop'
    }
    # -WindowStyle is only supported by Start-Process on Windows editions of
    # PowerShell; on PowerShell 7 for Linux/macOS it throws and would leave the
    # process handle null. Apply it only when hosting on Windows.
    $isWindowsHost = ($null -eq $IsWindows) -or $IsWindows
    if ($isWindowsHost) { $startArgs['WindowStyle'] = 'Hidden' }

    $proc = $null
    $startError = $null
    try {
        $proc = Start-Process @startArgs
    } catch {
        $startError = $_.Exception.Message
    }

    $url = $null
    if ($proc) {
        $deadline = (Get-Date).AddSeconds($DEVTUNNEL_URL_TIMEOUT)
        while ((Get-Date) -lt $deadline) {
            if ($proc.HasExited) { break }
            $text = ''
            if (Test-Path $stdoutPath) { $text += (Get-Content $stdoutPath -Raw -ErrorAction SilentlyContinue) }
            if (Test-Path $stderrPath) { $text += "`n" + (Get-Content $stderrPath -Raw -ErrorAction SilentlyContinue) }
            $matchedUrl = Select-DevTunnelUrl -Text $text -Port $Port
            if ($matchedUrl) {
                $url = $matchedUrl
                break
            }
            Start-Sleep -Milliseconds 500
            $proc.Refresh()
        }
    }

    [pscustomobject]@{
        Process    = $proc
        Url        = $url
        StdoutPath = $stdoutPath
        StderrPath = $stderrPath
        StartError = $startError
    }
}

function Resolve-ConfiguredDevTunnelPort {
    param([Parameter(Mandatory)][string]$TunnelId)

    $devTunnelCommand = Resolve-DevTunnelCommand
    if (-not $devTunnelCommand) {
        Write-Log 'devtunnel CLI not found. Run .\scripts\config-devtunnel.ps1 before starting the service with -TunnelId.' -Color Red
        return $null
    }

    $portList = Invoke-DevTunnelCli -Command $devTunnelCommand -Arguments @('port', 'list', $TunnelId)
    if (Test-DevTunnelAuthError $portList.Output) {
        Write-Log "devtunnel is not authenticated. Run 'devtunnel user login', then rerun this script." -Color Red
        return $null
    }
    if (Test-DevTunnelNotOwnedError $portList.Output) {
        Write-Log "Dev tunnel '$TunnelId' is not accessible to the current account; the tunnel ID is owned by a different account or in use elsewhere. Log in as the owner with 'devtunnel user login', or pick a new tunnel ID." -Color Red
        return $null
    }
    if ($portList.ExitCode -ne 0) {
        Write-Log "Failed to list dev tunnel ports for '$TunnelId': $($portList.Output.Trim())" -Color Red
        return $null
    }

    $httpPorts = @(Get-HttpDevTunnelPorts -Output $portList.Output)
    if ($httpPorts.Count -eq 0) {
        Write-Log "Dev tunnel '$TunnelId' has no configured HTTP port. Run .\scripts\config-devtunnel.ps1 -TunnelId $TunnelId first." -Color Red
        return $null
    }
    if ($httpPorts.Count -gt 1) {
        Write-Log "Dev tunnel '$TunnelId' has multiple HTTP ports ($($httpPorts -join ', ')). Remove the extra ports or recreate the tunnel, then rerun this script." -Color Red
        return $null
    }

    return [int]$httpPorts[0]
}

# Waits for each of $ProcessIds to exit, $TimeoutSec in all. A kill only asks
# the OS to end a process; a host that still runs when the next one starts (or
# when the loop exits) would hold the tunnel, so this fails loudly instead.
function Wait-ProcessExit {
    param([Parameter(Mandatory)][int[]]$ProcessIds, [int]$TimeoutSec = 10)

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    foreach ($id in $ProcessIds) {
        $p = Get-Process -Id $id -ErrorAction SilentlyContinue
        if (-not $p) { continue }
        $left = [int][Math]::Max(0, ($deadline - (Get-Date)).TotalMilliseconds)
        if (-not $p.WaitForExit($left)) {
            throw "Process $id is still running $TimeoutSec seconds after it was stopped."
        }
    }
}

# Ids of every process below $ProcessId, from one process snapshot.
function Get-ProcessDescendantIds {
    param([Parameter(Mandatory)][int]$ProcessId)

    $children = @{}
    foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
        $parent = $null
        try { $parent = $p.Parent } catch { }
        if (-not $parent) { continue }
        if (-not $children.ContainsKey($parent.Id)) { $children[$parent.Id] = @() }
        $children[$parent.Id] += $p.Id
    }
    $found = @()
    $next = @($ProcessId)
    while ($next.Count -gt 0) {
        $level = @($next | ForEach-Object { if ($children.ContainsKey($_)) { $children[$_] } } | Where-Object { $found -notcontains $_ })
        $found += $level
        $next = $level
    }
    $found
}

function Stop-ProcessTree {
    param(
        [Parameter(Mandatory)][int]$ProcessId,
        # One Win32_Process snapshot serves the whole walk; each CIM query can take
        # seconds on a loaded host.
        [object[]]$ProcessTable
    )

    # PowerShell 7 supports .NET's tree kill on every host. Avoid CIM on modern
    # Windows too: its process snapshot can stall shutdown on a loaded runner.
    # Windows PowerShell 5.1 still needs the CIM walk below.
    if ($PSVersionTable.PSVersion.Major -ge 7) {
        try { $root = Get-Process -Id $ProcessId -ErrorAction Stop } catch { return }
        # Note the descendants before the kill: a .cmd host's real process is a
        # child of cmd.exe, and the kill returns before any of them has ended.
        $tree = @($ProcessId) + @(Get-ProcessDescendantIds -ProcessId $ProcessId)
        try {
            $root.Kill($true)
        } catch {
            # It exited on its own meanwhile; the wait below checks the rest.
        }
        Wait-ProcessExit -ProcessIds $tree
        return
    }

    if (-not $PSBoundParameters.ContainsKey('ProcessTable')) {
        $ProcessTable = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    }
    $ProcessTable |
        Where-Object { $_.ParentProcessId -eq $ProcessId } |
        ForEach-Object { Stop-ProcessTree -ProcessId $_.ProcessId -ProcessTable $ProcessTable }

    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    Wait-ProcessExit -ProcessIds @($ProcessId)
}

function Stop-DevTunnel {
    param($TunnelSession)

    if (-not $TunnelSession -or -not $TunnelSession.Process) { return }
    $proc = $TunnelSession.Process
    $proc.Refresh()
    if (-not $proc.HasExited) {
        Write-Log "Stopping dev tunnel process $($proc.Id)..." -Color Yellow
        Stop-ProcessTree -ProcessId $proc.Id
    }
}

# Background watchdog for one serve iteration. `coc serve` blocks this script,
# so a job (its own PowerShell process) watches the tunnel instead: it re-hosts
# when the `devtunnel host` process exits or the service reports zero host
# connections on two checks in a row. It checks every
# COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC seconds (default 60), time-boxes each
# `devtunnel show` to COC_DEVTUNNEL_CLI_TIMEOUT_SEC (default 30), and records the
# host it owns in $PidFile so Stop-DevTunnelWatchdog can reap it.
# It stops when $StopFile appears, ending the host it started itself: Stop-Job
# alone could end it between starting a host and recording its id, and that
# host would outlive the loop.
$DevTunnelWatchdogScript = {
    param([string]$Command, [string]$TunnelId, [int]$HostPid, [string]$PidFile, [int]$Interval, [int]$CliTimeoutSec, [string]$LogFile, [string]$StopFile)

    function Write-WatchLog([string]$Message) {
        $entry = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
        Write-Output $entry
        if ($LogFile) { try { Add-Content -Path $LogFile -Value $entry -Encoding UTF8 } catch {} }
    }

    function Get-HostConnections {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $Command
        $psi.Arguments = "show `"$TunnelId`""
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        try {
            $p = [System.Diagnostics.Process]::Start($psi)
            $out = $p.StandardOutput.ReadToEndAsync()
            $err = $p.StandardError.ReadToEndAsync()
            if (-not $p.WaitForExit($CliTimeoutSec * 1000)) {
                try { $p.Kill() } catch {}
                return $null
            }
            if ("$($out.Result)`n$($err.Result)" -match '(?i)host\s*connections?\s*:\s*(\d+)') { return [int]$Matches[1] }
        } catch {}
        return $null
    }

    # Waits $Interval seconds; answers whether the watchdog is asked to stop.
    function Wait-Stop {
        $deadline = (Get-Date).AddSeconds($Interval)
        while ((Get-Date) -lt $deadline) {
            if (Test-Path $StopFile) { return $true }
            Start-Sleep -Milliseconds 200
        }
        Test-Path $StopFile
    }

    function Stop-Host($Process) {
        if ($isWindowsHost) { & taskkill /T /F /PID $Process.Id 2>&1 | Out-Null } else { try { $Process.Kill($true) } catch {} }
        $Process.WaitForExit(10000)
    }

    $isWindowsHost = ($null -eq $IsWindows) -or $IsWindows
    $proc = Get-Process -Id $HostPid -ErrorAction SilentlyContinue
    $misses = 0
    for (;;) {
        if (Wait-Stop) { break }
        if ($proc) { $proc.Refresh() }
        if ($proc -and -not $proc.HasExited) {
            $hosts = Get-HostConnections
            if ($hosts -eq 0) { $misses++ } elseif ($null -ne $hosts) { $misses = 0 }
            if ($misses -lt 2) { continue }
            if (Test-Path $StopFile) { break }
            Write-WatchLog "Dev tunnel '$TunnelId' shows no host connection; re-hosting..."
            # Never start a second host while the old one still holds the tunnel.
            if (-not (Stop-Host $proc)) {
                Write-WatchLog "Dev tunnel host $($proc.Id) is still running 10 seconds after it was stopped; not re-hosting."
                continue
            }
        } else {
            Write-WatchLog "Dev tunnel host for '$TunnelId' exited; re-hosting..."
        }
        $misses = 0
        $outPath = "$PidFile.out.log"
        $errPath = "$PidFile.err.log"
        $startArgs = @{
            FilePath               = $Command
            ArgumentList           = @('host', $TunnelId)
            PassThru               = $true
            RedirectStandardOutput = $outPath
            RedirectStandardError  = $errPath
        }
        if ($isWindowsHost) { $startArgs['WindowStyle'] = 'Hidden' }
        # A host that fails to start or exits again is retried on the next check.
        try { $proc = Start-Process @startArgs } catch { $proc = $null; Write-WatchLog "Re-hosting dev tunnel '$TunnelId' failed: $($_.Exception.Message)" }
        if ($proc) { Set-Content -Path $PidFile -Value $proc.Id -Encoding ASCII }
    }
    # The first host is the loop's; one started here ends with the watchdog.
    if ($proc -and $proc.Id -ne $HostPid) {
        $proc.Refresh()
        if (-not $proc.HasExited -and -not (Stop-Host $proc)) {
            Write-WatchLog "Dev tunnel host $($proc.Id) is still running 10 seconds after it was stopped."
        }
    }
}

function Start-DevTunnelWatchdog {
    param([Parameter(Mandatory)]$TunnelSession, [Parameter(Mandatory)][string]$TunnelId)

    $command = Resolve-DevTunnelCommand
    if (-not $command -or -not $TunnelSession.Process) { return $null }
    $interval = 60
    if ($env:COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC -match '^[1-9][0-9]*$') { $interval = [int]$env:COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC }
    $cliTimeout = 30
    if ($env:COC_DEVTUNNEL_CLI_TIMEOUT_SEC -match '^[1-9][0-9]*$') { $cliTimeout = [int]$env:COC_DEVTUNNEL_CLI_TIMEOUT_SEC }
    $pidFile = Join-Path ([IO.Path]::GetTempPath()) "coc-devtunnel-watch-$PID-$([guid]::NewGuid().ToString('N')).pid"
    $logFile = if ($Script:LogFile) { $Script:LogFile } else { '' }
    $job = Start-Job -ScriptBlock $DevTunnelWatchdogScript -ArgumentList @(
        $command, $TunnelId, $TunnelSession.Process.Id, $pidFile, $interval, $cliTimeout, $logFile, "$pidFile.stop"
    )
    # Its longest step: one `devtunnel show`, then ending the host it started.
    [pscustomobject]@{ Job = $job; PidFile = $pidFile; StopWithinSec = $cliTimeout + 15 }
}

function Stop-DevTunnelWatchdog {
    param($Watchdog)

    if (-not $Watchdog) { return }
    Set-Content -Path "$($Watchdog.PidFile).stop" -Value '' -Encoding ASCII
    if (-not (Wait-Job -Job $Watchdog.Job -Timeout $Watchdog.StopWithinSec)) {
        Write-Log "The dev tunnel watchdog did not stop within $($Watchdog.StopWithinSec) seconds; ending it." -Color Yellow
    }
    Stop-Job -Job $Watchdog.Job -ErrorAction SilentlyContinue
    if (-not $Script:LogFile) {
        Receive-Job -Job $Watchdog.Job -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
    }
    Remove-Job -Job $Watchdog.Job -Force -ErrorAction SilentlyContinue
    if (Test-Path $Watchdog.PidFile) {
        $hostPid = (Get-Content $Watchdog.PidFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($hostPid -match '^[0-9]+$') {
            Write-Log "Stopping re-hosted dev tunnel process $hostPid..." -Color Yellow
            Stop-ProcessTree -ProcessId ([int]$hostPid)
        }
    }
    Remove-Item $Watchdog.PidFile, "$($Watchdog.PidFile).stop", "$($Watchdog.PidFile).out.log", "$($Watchdog.PidFile).err.log" -Force -ErrorAction SilentlyContinue
}

# ── Build ──────────────────────────────────────────────────────────────────────

function Build-Coc {
    Write-Log '=== Installing dependencies ===' -Color Cyan
    Push-Location $repoRoot
    try {
        if (-not (Publish-NativeStage)) { return $false }
        npm install 2>&1 | ForEach-Object { Write-Host $_ }
        if ($LASTEXITCODE -ne 0) {
            Write-Log "npm install failed with exit code $LASTEXITCODE" -Color Red
            return $false
        }
        # The Rust addon is not part of `coc:link` (coc-native's `build` is plain
        # tsc on purpose). Without this the loop would restart onto a stale — or on
        # a fresh clone, absent — `.node`, and the server dies on first native use.
        # Exits 0 quietly when the addon is already newer than rust/.
        Write-Log '=== Ensuring native addon is up to date ===' -Color Cyan
        npm run ensure:native 2>&1 | ForEach-Object { Write-Host $_ }
        if ($LASTEXITCODE -ne 0) {
            Write-Log "Native addon build failed with exit code $LASTEXITCODE" -Color Red
            return $false
        }
        Write-Log '=== Building coc packages ===' -Color Cyan
        npm run coc:link 2>&1 | ForEach-Object { Write-Host $_ }
        if ($LASTEXITCODE -ne 0) {
            Write-Log "Build failed with exit code $LASTEXITCODE" -Color Red
            return $false
        }
        # Re-run npm install after coc:link — npm link in workspace packages prunes
        # optional peer deps (@openai/codex-sdk) from
        # root node_modules. A second install restores them cheaply from the local cache.
        npm install 2>&1 | ForEach-Object { Write-Host $_ }
        if ($LASTEXITCODE -ne 0) {
            Write-Log "Post-link npm install failed with exit code $LASTEXITCODE" -Color Red
            return $false
        }
        Write-Log 'Build succeeded.' -Color Green
        return $true
    } finally {
        Pop-Location
    }
}

function Get-NativeStageDir { Join-Path $repoRoot 'packages\coc-native\.native-stage' }

# Moves a finished stage into place; the server must not be running.
function Publish-NativeStage {
    $stage = Get-NativeStageDir
    if (-not (Test-Path $stage)) { return $true }
    node (Join-Path $repoRoot 'packages\coc-native\scripts\publish-staged.mjs') $stage 2>&1 | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) {
        Write-Log "Publishing the staged native build failed with exit code $LASTEXITCODE" -Color Red
        return $false
    }
    return $true
}

# Writes every Rust output into a stage directory; it goes live at the next restart.
function Invoke-PrebuildNative {
    $stage = Get-NativeStageDir
    Push-Location $repoRoot
    try {
        Write-Log '=== Prebuilding native addon (staged) ===' -Color Cyan
        Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
        $env:COC_NATIVE_STAGE_DIR = $stage
        $env:COC_ENSURE_NATIVE_STRICT = '1'
        # Yield to the serving server: child processes (cargo, rustc) inherit Idle priority.
        $self = Get-Process -Id $PID
        $oldPriority = $self.PriorityClass
        try { $self.PriorityClass = 'Idle' } catch { }
        try { npm run ensure:native 2>&1 | ForEach-Object { Write-Host $_ } } finally {
            try { $self.PriorityClass = $oldPriority } catch { }
            Remove-Item Env:COC_NATIVE_STAGE_DIR, Env:COC_ENSURE_NATIVE_STRICT -ErrorAction SilentlyContinue
        }
        if ($LASTEXITCODE -ne 0) {
            Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
            Write-Log "Native prebuild FAILED at step: build (exit $LASTEXITCODE; the 'native build step' line above names it). The running server was not touched." -Color Red
            return $false
        }
        node (Join-Path $repoRoot 'packages/coc-native/scripts/check-staged.mjs') $stage
        if ($LASTEXITCODE -ne 0) {
            Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
            Write-Log 'Native prebuild FAILED at step: verify staged binaries. Do not restart on this result.' -Color Red
            return $false
        }
        try {
            New-Item -ItemType Directory -Force -Path $stage | Out-Null
            New-Item -ItemType File -Force -Path (Join-Path $stage '.complete') | Out-Null
        } catch {
            Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
            Write-Log 'Native prebuild FAILED at step: write the .complete marker. Do not restart on this result.' -Color Red
            return $false
        }
        Write-Log 'Native prebuild succeeded. It goes live at the next restart.' -Color Green
        return $true
    } finally {
        Pop-Location
    }
}

if ($Prebuild) {
    if (Invoke-PrebuildNative) { exit 0 } else { exit 1 }
}

# ── Main loop ──────────────────────────────────────────────────────────────────

$first = $true
$tunnelEnabled = -not [string]::IsNullOrWhiteSpace($TunnelId)
if ($tunnelEnabled) {
    $resolvedPort = Resolve-ConfiguredDevTunnelPort -TunnelId $TunnelId
    if ($null -eq $resolvedPort) {
        exit 2
    }
    $Port = $resolvedPort
    Write-Log "Using dev tunnel '$TunnelId' configured HTTP port $Port." -Color Green
}

while ($true) {
    # Rotate log before each cycle to keep file size bounded
    Invoke-LogRotation

    # Build step
    if ($first -and $SkipInitialBuild) {
        Write-Log 'Skipping initial build (-SkipInitialBuild).' -Color Yellow
    } else {
        $ok = Build-Coc
        if (-not $ok) {
            Write-Log 'Build failed. Waiting 5s before retrying...' -Color Red
            Start-Sleep -Seconds 5
            continue
        }
    }
    $first = $false

    # Serve step
    $tunnelSession = $null
    $tunnelWatchdog = $null
    if ($tunnelEnabled) {
        $tunnelSession = Start-DevTunnel -TunnelId $TunnelId -Port $Port
        if (-not $tunnelSession -or -not $tunnelSession.Url) {
            Write-Log "Failed to host dev tunnel '$TunnelId' within $DEVTUNNEL_URL_TIMEOUT seconds. Aborting startup instead of serving locally without a working tunnel." -Color Red
            if (-not $tunnelSession) {
                Write-Log 'devtunnel CLI not found. Run .\scripts\config-devtunnel.ps1 before starting the loop with -TunnelId.' -Color Red
            } else {
                if ($tunnelSession.StartError) {
                    Write-Log "Could not start 'devtunnel host $TunnelId': $($tunnelSession.StartError)" -Color Red
                }
                $diag = ''
                foreach ($logPath in @($tunnelSession.StdoutPath, $tunnelSession.StderrPath)) {
                    if ($logPath -and (Test-Path $logPath)) {
                        $content = Get-Content $logPath -Raw -ErrorAction SilentlyContinue
                        if (-not [string]::IsNullOrWhiteSpace($content)) { $diag += $content }
                    }
                }
                if (-not [string]::IsNullOrWhiteSpace($diag)) {
                    Write-Log "devtunnel host output:`n$($diag.Trim())" -Color Red
                }
            }
            Write-Log "Verify you are logged in as the tunnel owner ('devtunnel user login') and that 'devtunnel host $TunnelId' works, then retry. Set COC_DEVTUNNEL_URL_TIMEOUT to wait longer." -Color Yellow
            Stop-DevTunnel -TunnelSession $tunnelSession
            exit 1
        }
        Write-Log "Dev tunnel URL: $($tunnelSession.Url)" -Color Green
        $tunnelWatchdog = Start-DevTunnelWatchdog -TunnelSession $tunnelSession -TunnelId $TunnelId
        # Tells the server which tunnel shares it, so phone pairing can mint
        # connect tokens for it (Admin > Server > Phones).
        $env:COC_DEVTUNNEL_ID = $TunnelId
        $env:COC_DEVTUNNEL_URL = $tunnelSession.Url
    }

    Write-Log "=== Starting coc serve (host $BindAddress, port $Port) ===" -Color Cyan
    Write-Log 'POST /api/admin/restart to rebuild and restart.'

    try {
        if ($Script:LogFile) {
            # Pipe coc serve output through Write-Log so it lands in the log file with timestamps
            & coc serve --no-open --port $Port --host $BindAddress 2>&1 | ForEach-Object {
                $entry = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $_"
                Write-Host $entry
                try { Add-Content -Path $Script:LogFile -Value $entry -Encoding UTF8 } catch {}
            }
        } else {
            & coc serve --no-open --port $Port --host $BindAddress
        }
        $exitCode = $LASTEXITCODE
    } finally {
        Stop-DevTunnelWatchdog -Watchdog $tunnelWatchdog
        Stop-DevTunnel -TunnelSession $tunnelSession
    }

    if ($exitCode -eq $RESTART_EXIT_CODE) {
        Write-Log "Restart requested (exit code $RESTART_EXIT_CODE). Rebuilding..." -Color Yellow
        continue
    }

    Write-Log "Server exited with code $exitCode. Stopping loop." -Color Cyan
    break
}
