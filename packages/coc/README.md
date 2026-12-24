# CoC (Copilot of Copilot)

CLI, server, and web dashboard for running AI agent chats, queues, and schedules across repositories. Setup and Docker: [root README](../../README.md).

```bash
npm install -g @plusplusoneplusplus/coc
coc serve
```

## Commands

| Command | Purpose |
|---------|---------|
| `coc serve` | Start the server and dashboard (default `127.0.0.1:4000`) |
| `coc queue submit\|list\|cancel\|status` | Manage server queue tasks |
| `coc skills list\|install\|install-bundled\|delete\|check-updates` | Manage skills in `.github/skills/` or `~/.coc/skills/` |
| `coc plugin browse\|install\|list\|update\|remove` | Manage plugins and marketplaces |
| `coc admin compact-db` | Shrink the database |
| `coc admin move-db [--back]` | Move the chats to a Postgres database, or back |
| `coc admin wipe-data` | Delete all runtime data |

Run `coc <command> --help` for options. Notable `serve` flags: `--host`/`--port`, `--data-dir`, and `--mcp` (serve CoC as an MCP server at `/mcp`; `features.mcpServer`, on by default, controls it in the config).

`coc serve` binds to loopback by default. `--host 0.0.0.0` (or `serve.host` in config) accepts remote connections.

## Configuration and data

`~/.coc/config.yaml` holds defaults; CLI flags override it.

```yaml
model: <model-id>
serve:
  port: 4000
```

The data directory (default `~/.coc`) holds `processes.db` (SQLite process store), per-repo data under `repos/<workspaceId>/`, skills, and logs.

### Chats in a Postgres database

The chats can live on any Postgres server, version 16 or newer with the encoding UTF8. This needs a CoC that runs without Node (`COC_SERVER_WITHOUT_NODE=1`), which is still experimental.

1. Create an empty database and stop CoC.
2. Run `coc admin move-db` and paste its address, such as `postgres://user:password@host/database`. The copy is compared with the original before CoC starts to use it, and `processes.db.before-postgres` keeps the original.
3. Start CoC. `coc admin move-db --back` brings the chats back into `processes.db`.

The connection is encrypted and the server's certificate is checked. Add `?sslrootcert=/path/to/ca.pem` for a provider with its own certificates, such as Amazon RDS. Use the direct address of the database, not one of a pooler that shares connections between transactions. One CoC server uses a database at a time. When the database can't be reached, CoC says so and never goes on with a local file. Settings, sign-ins, notes, artifacts and other files stay in the data directory.

Exit codes: `0` success, `1` execution error, `2` config/validation error, `3` AI unavailable, `75` restart requested, `130` cancelled.

## Client library

`@plusplusoneplusplus/coc-api` holds the protobuf services and the generated Connect client for calling a running server; see [packages/coc-api](../coc-api/).

## Development

```bash
npm run build -w packages/coc
npm run test:run -w packages/coc
```
