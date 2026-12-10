# CoC (Copilot of Copilot)

CLI, server, and web dashboard for running AI agent chats, queues, schedules, and YAML workflows across repositories. Setup and Docker: [root README](../../README.md).

```bash
npm install -g @plusplusoneplusplus/coc
coc serve
```

## Commands

| Command | Purpose |
|---------|---------|
| `coc serve` | Start the server and dashboard (default `127.0.0.1:4000`) |
| `coc run <path>` | Run a workflow YAML file or package directory |
| `coc validate <path>` | Validate workflow YAML |
| `coc list [dir]` | List workflow packages |
| `coc queue submit\|list\|cancel\|status` | Manage server queue tasks |
| `coc skills list\|install\|install-bundled\|delete\|check-updates` | Manage skills in `.github/skills/` or `~/.coc/skills/` |
| `coc admin wipe-data` | Delete all runtime data |

Run `coc <command> --help` for options. Notable `serve` flags: `--host`/`--port`, `--data-dir`, `--container-url` (register with a coccontainer gateway), and `--mcp` (expose CoC as a loopback-only Streamable HTTP MCP server at `/mcp` for this run; `features.mcpServer` enables it persistently).

`coc serve` binds to loopback by default. `--host 0.0.0.0` (or `serve.host` in config) accepts remote connections.

## Configuration and data

`~/.coc/config.yaml` holds defaults; CLI flags override it.

```yaml
model: <model-id>
serve:
  port: 4000
```

The data directory (default `~/.coc`) holds `processes.db` (SQLite process store), per-repo data under `repos/<workspaceId>/`, skills, and logs.

Exit codes: `0` success, `1` execution error, `2` config/validation error, `3` AI unavailable, `75` restart requested, `130` cancelled.

## Teams direct messages

CoC can send to an **existing one-on-one Teams chat** over IC3. Enable the bridge in **Connections > Teams**, authenticate its Teams MCP endpoint, and set an explicit IC3 region (`amer`, `emea`, or `apac`). Settings are server-global (`teams-messaging.json`, `/api/messaging/teams/config`).

1. Get the chat ID and the recipient's Entra object ID from authorized Teams discovery. Never guess IDs or create a chat.
2. Read `GET /api/messaging/teams/status`; use its current `connectionId` (reconnecting invalidates it).
3. `POST /api/messaging/teams/direct-message`:

   ```json
   { "chatId": "19:...@thread.v2", "recipientId": "<object-id>", "connectionId": "<id>",
     "content": "Hello from CoC.", "contentType": "text" }
   ```

CoC verifies the chat is the exact `oneOnOne` between the signed-in account and the recipient before sending. Verification and the write share a 10-second deadline.

| Status | Meaning |
|--------|---------|
| `201` | Accepted; receipt includes `message.messageId` |
| `400` | Invalid destination, body, or options |
| `409` | Unavailable configuration, access, or connection, or a definite rejection (see `code`, `outcome`) |
| `502` | Unknown delivery; the message may have arrived |

**Never replay an unknown delivery automatically**; check through Teams reads first. CoC never retries, falls back to Graph/MCP, or switches region. IC3 is an experimental private protocol. Not supported: chat creation, group/channel targets, replies, mentions. Connector-level IC3 sends (`operationRoutes.chatSend`/`selfSend`) are covered in [coc-connector](../coc-connector/AGENTS.md).

## Client library

`@plusplusoneplusplus/coc-client` calls a running server from Node or the browser; see its [README](../coc-client/README.md).

## Development

```bash
npm run build -w packages/coc
npm run test:run -w packages/coc
```
