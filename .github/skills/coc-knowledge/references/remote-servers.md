# Remote Servers

One dashboard can work with several CoC servers. Repos, projects and chats on a remote server appear next to local ones. [Clone routing](spa/remote-shell.md#routing-calls) decides which server gets each call.

## Connection kinds

| Kind | Connection |
|------|------------|
| Direct URL | A fixed address; health checks only |
| Dev Tunnel | A Microsoft Dev Tunnel id, connected with a managed `devtunnel connect` process |
| SSH | A managed `ssh -N` port forward |

The tunnel id is the durable identity; URLs and local ports change on every connect. Each server also has a stable `serverIdentity`, so CoC recognizes the same server behind different addresses.

coc-server (`packages/coc-native/rust/server/src/remote_servers.rs`) keeps the saved list, runs the connectors and asks remotes for their health; Node reads a copy of the list. Connection state, repo listing and agent actions are decided in `packages/coc-native/rust/core/src/remote_servers`. Connectors reconnect with backoff, and stale attempts cannot overwrite a newer connection. The SSH and Dev Tunnel connectors (`remote_servers/ssh.rs`, `devtunnel.rs`) are thin shells over the cores in `rust/core/src/remote_connectors/`, which own their state, backoff, error texts and logs.

An SSH entry remembers the identity reached through its own forward. If its port is occupied, CoC uses the existing tunnel only when its identity matches, checks it periodically, and starts its own forward when it goes away. While a verified forward still holds the local port, an unavailable CoC server gets cheap health checks rather than new SSH processes or exponential delays. SSH connection failures still back off independently per server. Older entries can recover an identity from matching server-written thread reports recorded before the forwarding regression; conflicting or missing evidence is never adopted.

## Hosting a server on a tunnel

```bash
./scripts/config-devtunnel.sh --tunnel-id <id>    # once: create the tunnel and port
./scripts/coc-serve-loop.sh --tunnel-id <id>      # serve and host it
```

Windows has the same scripts as `.ps1`. The tunnel needs exactly one HTTP port, and both machines need `devtunnel user login` with an account that may use it.

## What a remote server can do

- Serve its repos to this dashboard, including Git, files, terminals and chats.
- Host sandboxes for this server's projects, with its own quotas and `sandboxes.hostEnabled` switch.
- Receive commits from another server (`TransferCommits`) without a shared remote.
- Take a message for one of its projects from a project here, and send the reply back when the turn ends (`peers/project-messages.ts`).

## Phones

Phones pair with a one-time QR code and reach CoC over Tailscale, a Dev Tunnel or SSH. Each phone has its own device secret, and the phone gate checks it before any handler: `phone-gate.ts`, or coc-server's `phone_ports.rs` when it owns the ports phones come in through (`COC_STORE_OWNER_PHONE_PORTS=server`). Phones cannot use device administration.
