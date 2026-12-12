# CoC Service Management (Windows)

`scripts/Manage-CoCService.ps1` manages `coc-serve-loop.ps1` as a Windows Task Scheduler task running under the SYSTEM account at startup.

## Usage

```
.\scripts\Manage-CoCService.ps1 <Command> [options]
```

| Command | Description |
|---------|-------------|
| `install` | Register the startup task (requires elevation). Runs an initial build by default. `-TunnelId` also hosts a configured Microsoft Dev Tunnel. |
| `uninstall` | Stop and remove the task (requires elevation). |
| `start` | Start the task immediately (no reboot required). |
| `stop` | Stop the task and kill all CoC-related processes. |
| `restart` | `stop` then `start`. |
| `status` | Task state, running PIDs, log file size, last log line. |
| `logs` | Print the last N log lines; `-Follow` tails continuously. |

## Options

| Option | Default | Notes |
|--------|---------|-------|
| `-Port` | `4000` | Non-tunnel mode only. |
| `-BindAddress` | `127.0.0.1` | `0.0.0.0` exposes all interfaces. Named `-BindAddress` because `$Host` is a PowerShell automatic variable. |
| `-TunnelId` | — | Host the configured Dev Tunnel and use its persisted HTTP port binding. |
| `-NoBuildSkip` | off | Build on every start, not just install. |
| `-LogLines` | `50` | Tail size for `logs`. |
| `-Follow` | off | Follow log output. |
| `-TaskName` | `CoCServer` | Task Scheduler entry name. |

## Native Addon Bootstrap

The install command's initial build runs `npm run ensure:native` before
`coc:link` and before task registration. On a fresh checkout, `ensure:native`
downloads the official Windows `rustup-init`, installs the minimal toolchain
under the installing account, and builds the addon. Set
`COC_NATIVE_AUTO_INSTALL_RUST=0` to require manual provisioning. The generated
N-API binary remains in the repository, so a SYSTEM-mode task can start
without access to the installing user's Cargo directory.

## Tunnel Setup

Configure the tunnel first: `.\scripts\config-devtunnel.ps1 [-TunnelId <id>] [-Port <port>]`. The service loop reads the configured tunnel port and only starts/stops `devtunnel host`; while `coc serve` runs, a watchdog job re-hosts it if the host exits or the service reports no host connection twice in a row.

Tunnel cleanup uses .NET process-tree termination on PowerShell 7 on all hosts.
Windows PowerShell 5.1 walks one CIM process snapshot to stop descendants first.

## Logs

Log file `~/.coc/logs/coc-service.log`, rotated automatically at 10 MB.
