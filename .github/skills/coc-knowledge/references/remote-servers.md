# CoC DevTunnel Remote Servers

How CoC exposes a server from one machine through Microsoft Dev Tunnels and connects to it
from another CoC dashboard. Two flows: **hosting** a CoC server behind a DevTunnel, and
**registering** that tunnel as a remote server in another dashboard.

Durable connection identity is the tunnel ID (e.g. `my-remote-coc`), not the public DevTunnel URL. CoC
stores the ID and resolves the current local endpoint at connect time.

## Host-side setup

```powershell
.\scripts\config-devtunnel.ps1 -TunnelId my-remote-coc
.\scripts\coc-serve-loop.ps1 -TunnelId my-remote-coc
```

For a persistent Windows service, replace the second line with
`.\scripts\Manage-CoCService.ps1 install -TunnelId my-remote-coc` then `... start`; it wraps
the same serve loop in a scheduled task. Do not pass `-Port` with `-TunnelId` — the port
belongs to the DevTunnel binding and is configured by `config-devtunnel.ps1`.

`config-devtunnel.ps1` ensures the `devtunnel` CLI is available, creates or reuses the tunnel
ID, creates or reuses exactly one HTTP port binding, and picks a stable free local port when
`-Port` is omitted.

`coc-serve-loop.ps1 -TunnelId <id>` reads the configured HTTP port with
`devtunnel port list <id>`, starts `devtunnel host <id>`, starts
`coc serve --no-open --port <configured-port>`, and stops the hosted tunnel process on exit.
In tunnel mode it hosts the tunnel **before** announcing the serve step: if `devtunnel host`
fails to start or publishes no public URL within `COC_DEVTUNNEL_URL_TIMEOUT` seconds (default
30), the loop prints the captured host output, skips `coc serve`, and exits `1` rather than
serving on localhost with a dead tunnel. On PowerShell 7 for Linux/macOS the host process is
launched without the Windows-only `-WindowStyle Hidden`, which otherwise throws.
While `coc serve` runs, a background watchdog (a job in PowerShell, a subshell in bash) checks
every `COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC` seconds (default 60) and re-hosts the tunnel when
the `devtunnel host` process has exited or `devtunnel show` reports zero host connections twice
in a row (`devtunnel show` is time-boxed by `COC_DEVTUNNEL_CLI_TIMEOUT_SEC`, default 30). The
watchdog and any host it started stop with the serve iteration.

### Linux/WSL equivalents

The bash ports mirror the PowerShell scripts one-to-one and share `scripts/devtunnel-utils.sh`:

```bash
./scripts/config-devtunnel.sh --tunnel-id my-remote-coc
./scripts/coc-serve-loop.sh --tunnel-id my-remote-coc
```

`--tunnel-id`/`-t` maps to `-TunnelId`, `--port`/`-p` to `-Port`; the default tunnel ID is
`<hostname-lowercased>-coc`. `config-devtunnel.sh` installs the Linux or macOS `devtunnel`
build when missing. When the tunnel ID belongs to a different account (devtunnel reports
`Tunnel not found`, `request not permitted`, or `unauthorized tunnel access`), both scripts
print "owned by a different account or in use elsewhere" and exit `2`.

## Dashboard-side registration

The Servers view is enabled by default through `servers.enabled` and supports two remote
server kinds: **Direct URL** (a fixed `http(s)://` CoC server URL) and **DevTunnel ID** (a
tunnel ID CoC connects to locally). Entries persist machine-wide in the `remote-servers`
collection of the SQLite `documents` table (`servers/remote-server-store.ts`), listed oldest
first; a legacy `~/.coc/remote-servers.json` is imported once and deleted. Each record:

```json
{
  "id": "<generated-id>",
  "label": "dev-vm",
  "kind": "devtunnel",
  "tunnelId": "my-remote-coc",
  "addedAt": 0,
  "updatedAt": 0
}
```

## Connection lifecycle

When a DevTunnel server is created, tested, health-checked, or explicitly connected:

1. Run `devtunnel port list <tunnelId>`; require exactly one HTTP port (the remote/host port).
2. Start `devtunnel connect <tunnelId>` unless CoC already manages a child process for it.
3. Read the **forwarded local port** from connect stdout/stderr (lines like
   `Forwarding from 127.0.0.1:<local> to host port <host>`), because `devtunnel connect`
   forwards the remote port to a possibly-random local port. If no forwarding line appears
   within `forwardReadyTimeoutMs` (default 10s), fall back to the configured HTTP port.
4. Build the effective local URL `http://127.0.0.1:<forwarded-local-port>`.
5. Poll `GET /api/health` on it until ready or the readiness timeout (default 20s) expires.
   Each attempt has its own budget (`healthRequestTimeoutMs`, default 5s) so WAN relay latency
   does not clamp it to the poll interval.
6. Mark runtime state `online`, recording local port, effective URL, and public URL when the
   CLI output includes one.

Multiple registered servers may point at the same tunnel ID; CoC deduplicates the managed
connection by tunnel ID.

## Runtime state

### Sandbox thread previews

`SandboxService` lists retained sandbox chats with owner-scoped, light history
pages for finished-run previews. It reads the newest four turns, paging backward
only across display-only or historical tails until it finds the latest response
or request boundary. Preview-cache misses do not hydrate entire transcripts.

### Server identity

Server composition provisions a UUID in `<dataDir>/server-identity.json` through
`servers/server-identity.ts`; `/api/health` advertises it as `serverIdentity`.
This installation-wide identity is shared by every workspace and remains stable
across restarts, SSH/DevTunnel connections and forwarded-port changes. Atomic
create-only publication makes concurrent startups agree. Corrupt or unreadable
files fail startup. The optional client contract supports older servers with
identity unavailable. Registry IDs and tunnel IDs identify connections separately.
Remote health, runtime and server-list contracts expose the destination identity.
The runtime caches probes by connection alias, publishes identity only for the
probed endpoint, and revokes delayed results on registry edits/removals or newer
probes. A successful response without identity clears the cached value. Dashboard
server-list reads refresh direct URLs and online managed connections in the
background; idle/offline managed connections are not connected by listing.

### Connection state

The persisted entry holds durable configuration only. Runtime fields are computed by the
running server and returned by the API:

| Field | Meaning |
| --- | --- |
| `status` | `idle`, `connecting`, `online`, `offline`, or `failed` |
| `effectiveUrl` | Local URL used by the current dashboard server, e.g. `http://127.0.0.1:51234` |
| `localPort` | Forwarded local port from `devtunnel connect` (falls back to the port-list HTTP port) |
| `publicUrl` | Public DevTunnel URL when available from CLI output |
| `lastChecked` | Last runtime state or health check timestamp |
| `lastError` | Last connector error, if any |

Health checks call `ServerService.GetServer` (name, version, commit, identity, chat count,
start time for uptime); restart is `ServerService.RestartServer`. With no effective local endpoint, health is offline and the error
surfaces the underlying connector failure (auth, missing CLI, readiness timeout).

Direct URL servers have no managed connector, so their `status` is the last health-probe result
against the configured `url`, cached per server id by `RemoteServerRuntimeService`: `online`
when reachable, `offline` when not, `idle` before the first probe. The probe runs on create,
edit, and `GetRemoteServerHealth`; `ListRemoteServers` also refreshes reachability in the
background (stale-while-revalidate) so a reachable direct-URL server converges to `online` and
contributes its clones to the dashboard.

## API

Clients use `ServerService` remote-server methods (Connect RPC, `packages/coc-api/proto/coc/v1/server.proto`, messages in `remote_server.proto`);
there are no `/api/servers` REST routes.

| RPC | Description |
| --- | --- |
| `ListRemoteServers` | Direct URL, DevTunnel and SSH servers with runtime state |
| `AddRemoteServer` | Add a server; DevTunnel entries attempt connection immediately |
| `UpdateRemoteServer` | Edit label, address or local port (field mask) |
| `RemoveRemoteServer` | Remove a server; unused tunnel connections are disconnected |
| `TestRemoteServer` | Test an input before saving |
| `ReconnectRemoteServer` | Kill and recreate the managed `devtunnel connect` / `ssh -N` process |
| `RestartRemoteServer` | Ask the remote CoC to restart |
| `GetRemoteServerHealth` | Connect if needed, then probe health |
| `TransferCommits` | Export commits from a repo on one server (this one or a remote) and apply them on another, server to server |

Direct URL servers do not support reconnect — there is no managed process.

`TransferCommits` names the source and target repo ids plus server ids (empty means the current
CoC) and the commits, oldest first. It does one ExportPatch on the source and one
Run{apply_patch} on the target regardless of range size; a target refusal (dirty tree,
conflicts, repo-mismatch) comes back in `result` with `success` false, and nothing returns
effective URLs or local paths.

## Reconnect behavior

DevTunnel reconnect kills the managed `devtunnel connect` child and repeats port discovery,
forwarded-port resolution and health readiness. Connect/reconnect requests share an in-flight
attempt per tunnel ID across registered aliases and workspaces. Every successful connection
arms an unref'ed six-hour renewal timer automatically, with no configuration. Manual reconnect
resets that deadline. Renewal failures publish `failed` and `lastError`; subsequent connect or
health requests can recover, without a background retry loop. A `devtunnel connect` child can
stay alive while its forward no longer reaches the remote (sleep, network change, host
re-host), and `connect()` short-circuits on a live child, so `RemoteServerRuntimeService`
reconnects the tunnel in the background after `STALE_TUNNEL_HEALTH_MISSES` (2) failed health
probes in a row while the connector still reports `online`.

Disconnect, last-alias removal/replacement, child failure and connector disposal cancel renewal.
Generation checks prevent late discovery/readiness results from spawning a child or publishing
state for a stopped or replaced attempt. Server shutdown disposes the connector. Direct URL
servers have no renewal timer. SSH reconnect recreates `ssh -N` and repeats health readiness;
unexpected SSH exits retain their exponential-backoff recovery.

## Common failure modes

| Symptom | Cause | Fix |
| --- | --- | --- |
| `devtunnel CLI is not installed or not on PATH` | Dashboard machine cannot run `devtunnel` | Install the CLI or add it to `PATH` |
| `devtunnel CLI is not authenticated` | CLI cannot access the tunnel | `devtunnel user login` |
| `No HTTP ports are configured for this DevTunnel` | Tunnel exists with no HTTP binding | Run `config-devtunnel.ps1 -TunnelId <id>` host-side |
| `Multiple HTTP ports are configured for this DevTunnel` | CoC cannot choose a single local endpoint | Remove extra HTTP ports or recreate the tunnel |
| `... is not accessible to the current account` / `owned by a different account` | Host and dashboard logged in with different identities | `devtunnel user login` as the owner, or use another tunnel ID |
| Health offline with no effective endpoint | Connector failed before local URL resolution | Read the surfaced connector error; verify `devtunnel port list <id>` |
| Health offline with an HTTP or fetch error | Tunnel connected but CoC is unreachable on the resolved port | Verify the host runs `coc serve` on the configured tunnel port |

## Implementation map

Core connector classes and types live in `@plusplusoneplusplus/forge/connectors`;
coc server files re-export from forge.

- `scripts/config-devtunnel.ps1` — tunnel and HTTP port binding.
- `scripts/coc-serve-loop.ps1` — hosts the tunnel and runs `coc serve`.
- `scripts/Manage-CoCService.ps1` — scheduled-task wrapper.
- `scripts/config-devtunnel.sh`, `scripts/coc-serve-loop.sh`, `scripts/devtunnel-utils.sh` —
  Linux/WSL equivalents.
- `packages/forge/src/connectors/types.ts` — `RemoteServer`, `SshRemoteServer`, connection states.
- `packages/forge/src/connectors/health.ts` — `waitForHealth`, `startProcess`, `defaultHealthChecker`.
- `packages/forge/src/connectors/ssh-connector.ts` — `ssh -N` child processes with auto-reconnect.
- `packages/forge/src/connectors/devtunnel-connector.ts` — `devtunnel connect` processes and readiness polling.
- `packages/forge/src/connectors/devtunnel-port-parser.ts` — parses `devtunnel port list` output.
- `packages/coc/src/server/servers/remote-server-store.ts` — validates and persists entries.
- `packages/coc/src/server/servers/remote-server-health.ts` — probes remote CoC health and metadata.
- `packages/coc/src/server/servers/remote-server-runtime-service.ts` — runtime decoration,
  direct-URL health caching, connector lifecycle, health checks, restart proxying.
- `packages/coc/src/server/servers/commit-transfer.ts` — `TransferCommits`: GitService.ExportPatch on the source, Run{apply_patch} on the target.
- `packages/coc/src/server/servers/workspace-directory.ts` — local + remote repo listing, remote chat start, and remote recent-chat listing (`listRemoteChats`) for the `list_workspaces` / `send_message` LLM tools (see [llm-tools.md](llm-tools.md)) and messaging `list remotes` / `list topics <n.m|name@server>`.
- `packages/coc/src/server/servers/remote-servers.ts` — builds the runtime and transfer; `rpc/remote-server-service.ts` serves them.
- `packages/coc-api/src/remote-server-compat.ts` — `cherryPickTransfer` in the old REST response shape for the dashboard.
- `packages/coc-dashboard/src/react/features/servers/` — dashboard UI.
