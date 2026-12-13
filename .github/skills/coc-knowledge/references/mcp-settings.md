# MCP Settings (Workspace-Scoped)

Workspace MCP servers are a merge of global servers from `~/.copilot/mcp-config.json` (root key `mcpServers`) and workspace servers from `<root>/.vscode/mcp.json` (root key `servers`, read via Forge MCP loader helpers). Workspace entries override global entries with the same name. Extra fields (`description`, `toolScope`) are stored directly on server entries in those files; consumers that ignore unknown keys keep working.

One resolver, `resolveWorkspaceMcp` (`packages/coc/src/server/workspaces/workspace-mcp-resolver.ts`), feeds the settings list/detail/mutation routes, live tool discovery, OAuth start and every chat turn (`resolveChatMcpServersForWorkspace`, first turns, follow-ups and tool scripting), so the page shows what chats run.

Chat and owner-bound scripts (canvas `host.runScript`) use
this workspace resolution when `features.toolScripting` and
`features.toolScriptingMcp` are enabled; both default on and explicit `false` on
either disables script MCP access. Server/tool allowlists, existing approval policy
and per-run cleanup apply, including unattended approval denial. Script clients
cannot initiate OAuth, refresh tokens or use provider-native credentials; see
[LLM tools](llm-tools.md#run_tool_script) for the scope and authentication contract.

## CoC as an MCP server

Everything above configures MCP servers CoC *uses*. Separately, `packages/coc/src/server/mcp/` serves CoC itself to outside MCP clients at `/mcp` on the server port (Streamable HTTP only, no stdio). `features.mcpServer` (default on, live) turns it off; `coc serve --mcp` forces it on for this run; the CoC Desktop **MCP Server** menu flips the setting through `PUT /api/admin/config`. While off the endpoint answers `404`. It is stateless (a fresh MCP server and transport per POST, no sessions; GET/DELETE `405`) and loopback-only: peer address, `Host` and any `Origin` must be loopback, else `403`.

A chat's id is the process id (`queue_<taskId>` for one started here); read tools call it `chatId`, the thread tools `thread`. Tools: `list_workspaces`, `send_message` (below), `list_chats`, `get_chat` (`waitSeconds` ≤ 120 polls until idle; falls back to the queue task before the process exists), `search_chats`, `cancel_thread` (queue task first, then the process). Each proxies CoC's REST API through `CocClient` at the server's own loopback URL and reuses `coc queue` request building and error text.

Remote CoC servers registered in the Servers view (see [remote-servers.md](remote-servers.md)) are exposed one level deep. `list_workspaces` returns `{ workspaces, servers }`: local rows (with `rootPath`, `server: "local"`) plus each remote's `GET /api/workspaces` rows, fetched in parallel with a 5 s timeout per server, with ids `remote:<serverId>:<workspaceId>` (the dashboard clone key) and no `rootPath`; `servers` reports each remote online or offline. Any tool given a `remote:` workspace or chat id runs the same REST call through a `CocClient` at that server's effective URL and qualifies the `chatId`/`workspaceId` values it returns the same way. `list_chats`/`search_chats` without a `workspaceId` stay local. An unregistered server or one without an effective URL is a tool error, never a local fallback. Wiring: `createRemoteChatToolsSource(remoteServerRuntime)` in `mcp-routes.ts`. `list_remote_servers` (read-only, present when the server list is wired) returns the same machine rows with sandbox capacity as the chat tool of that name ([llm-tools.md](llm-tools.md#list_remote_servers)). `send_message` is the one way to start or continue a thread, as in the chat tool of that name: with `thread` it posts a follow-up (`delivery: steer` maps to `deliveryMode: steer`; new-thread fields are refused); without it, exactly one place: `workspaceId` (in place, local or remote, the old `start_chat` path), `project` (a sandbox thread for this server's project through `projectThreads.start`, optional `repos` and `server`; a project that runs in its folder is an error), or `repos` alone (a sandbox thread on this server: `SandboxService.create` with `firstChat`, `{ content, repos[{url, baseRef?, readOnly?, setupCommand?}], title?, requestId?, origin?, attachments? }`, returning `{ sandbox }` whose `firstChat` reports the queued chat). Other CoC servers use the `repos` form to start project threads on a remote reached through a tunnel (`servers/remote-mcp-client.ts`); the tunnel forward arrives on loopback, so the loopback check holds.

## Repo groups

A group resolves global < live members' `.vscode/mcp.json` (membership order) < the group root's own `.vscode/mcp.json`:

- A member contributes only servers its own `enabledMcpServers` allows; its `enabledMcpTools` entry narrows the tool list. The group's tool allow-list intersects member-sourced lists (never widens them); for global/group servers it replaces the list as in a repo.
- Member stdio servers are anchored to the member root: `cwd` (default the member root) resolves against it and relative command paths resolve against that `cwd`. Bare commands keep PATH lookup; `${workspaceFolder}`-style variables are not substituted. Discovery probes run stdio servers from the same execution directory as the runtime.
- Same-name member definitions are compared by an in-memory fingerprint of the full resolved connection (transport, command, args, cwd, env, url, headers, tools, timeout, enabled). Identical ones fold into one server with `sharedWith`; distinct ones resolve to the first member in group order and list the losers in `conflicts`. Different names stay separate servers, because policies are keyed by name.
- Stale members, unreadable member configs and an unreadable membership file are reported in `sources` and contribute nothing. Membership is re-read on every resolution; `forceReload` also bypasses member config caches.
- A group whose workspace record cannot be read resolves chat MCP to `{}` instead of an unfiltered default load.
- Group Settings → MCP (`McpServersPanel` `groupMode`) uses the compact rows with source pills (`global`, `group config`, member name with `+N` shared and `· conflict`; tooltip and Overview give the full sentence), lists Group config/member/global source rows with stale, load-failure and disabled-in-repo states, and hides definition edits; enablement and tool allow-lists stay on the group.

## REST API

All routes are workspace-scoped under `/api/workspaces/:id/mcp-config`.

### `GET /api/workspaces/:id/mcp-config`

Returns the effective `availableServers` plus `sources.global`, `sources.workspace` and group `sources.members` with load errors and member policy. Rows expose name, transport, URL/command, source, effective/overridden flags, member/shared/conflicting owners, description and status, never env, headers or arguments. `?forceReload=true` bypasses the config-file cache.

Config reads are passive. Remote `status` uses a discovery observation for the same workspace, execution root, name and configuration for up to 30 seconds; otherwise it reflects credential-owner evidence or `unknown`. The credential owner is the provider's token store: the Copilot cache for Copilot, the Claude Code or Codex store when that is the installation provider (`ctx.mcpTokenStore`, looked up by server name, URL and headers), native Teams auth for Teams. A successful connection does not identify its auth mechanism. Disabled servers are `off`.

### `GET /api/workspaces/:id/mcp-config/tools`

Discovery probes enabled servers. With generic OAuth enabled and Copilot as the installation provider, remote probes use short-lived, read-only SDK sessions and the exact server's live tool catalog. They never call login. Native Teams uses its own credential; other providers use the configured transport without borrowing Copilot credentials. Stdio retains its resolved execution directory.

### `GET /api/workspaces/:id/mcp-config/:server/detail`

Full detail for one server, available only here: `description`, `envKeys` (key names, values masked), `args` (full array), `toolScope` (`"all"` | `"readonly"` | `"allowlist"`), `source` (`"global"` | `"workspace"`, or `"member"` plus `member` when a group server is defined by a member, read from that member's file), and `rawJson` (the server's JSON block from its config file).

### `PUT /api/workspaces/:id/mcp-config`

A **partial patch** of the workspace MCP policy. The two fields have separate persistence owners, so each is applied by property PRESENCE: an omitted field is left untouched, an explicit `null` clears it. At least one must be present (`MISSING_FIELDS` otherwise). A tools-only caller therefore never sends a server-list snapshot — sending a stale one is how an older write could revert a newer server toggle.

- `enabledMcpServers` — array of server names, or `null` to enable all. Stored on the workspace record.
- `enabledMcpTools` — `Record<string, string[]>`, server name → enabled tool names, or `null` to clear. When set for a server, only those tools are used at runtime. Stored in per-repo preferences JSON at `~/.coc/repos/<workspaceId>/preferences.json`.

Responds with `{ workspace, enabledMcpServers, enabledMcpTools }` — the canonical policy after the patch, including the field the request did not touch.

### `PUT /api/workspaces/:id/mcp-config/:server`

Updates `description`, `args`, `env` (key-value pairs merged into existing), and `toolScope` in the server's own source file (global or workspace, whichever currently defines it). On a group, a member-defined server returns 409 (edit it in that repo); this also applies to DELETE and migrate, so a group page never writes a member or a same-named global entry.

### `DELETE /api/workspaces/:id/mcp-config/:server`

Removes the server from its source config file only.

### `POST /api/workspaces/:id/mcp-config`

Adds a server entry. Body: `{ name, type, command?, url?, args?, env?, description?, toolScope?, scope: "global"|"workspace" }`. No PATH validation — saves immediately.

### `POST /api/workspaces/:id/mcp-config/test`

Tests connectivity to an MCP server that need not be registered. Body: `{ type, command?, url?, args?, env? }`. stdio spawns the process, sends JSON-RPC `initialize`, awaits the response with a 10-second timeout, and always kills the process. http/sse sends an HTTP GET; any 2xx–4xx counts as reachable. Response `{ success, message, protocolVersion?, serverName? }`, HTTP 200 on success and 422 on failure.

### `POST /api/workspaces/:id/mcp-config/:server/migrate`

Moves a server between scopes. Body: `{ targetScope: "global"|"workspace" }`.

## OAuth Routes

`POST /api/mcp-oauth/start` resolves configured HTTP/SSE MCP servers through the
workspace's effective resolution (workspace over global; group members included). `Microsoft Teams` starts native sign-in;
other servers use the active AI SDK's `createClient` when generic MCP OAuth is
enabled. Generic `force: true` clears matching cache entries and selects
`forceReauth`; Teams reauthentication does not touch that cache. Pending-lifecycle
routes are available for native Teams independently of the generic OAuth flag.

The OAuth initiator waits for the SDK session's MCP server to finish loading before calling login and bounds that call to 30 seconds. Without an authorization URL, the exact server's live runtime `connected` state confirms completed broker sign-in; a valid shared-cache token also confirms authentication when no OAuth-required event exists. Empty login responses alone fail. Pending browser flows check runtime connection and cache state, with bounded status RPCs and cancellation-safe completion. OS-vault tokens do not require token JSON files.

The panel gives current discovery precedence over config hints for enabled servers: success is `ok`, an auth challenge is `auth` and connection failures are `err`. Completing OAuth repeats discovery before refreshing config. Explicit re-authentication sends `force: true`.

### Chat authentication prompts

`useChatMcpOAuthPrompts` owns visible auth requests and retired IDs, scoped by
server, workspace and chat. Individual and bulk dismissal retire only shown IDs
for the mounted chat surface, including navigation back; fresh IDs remain eligible.
Cards use the owning client for polling, retry and DELETE cancellation. Scoped
pending routes require matching workspace/process query parameters. DELETE uses
native cancellation and manager removal; holder sessions release removed entries.
Late poll/SSE results cannot restore retired cards or retry them. Cancellation
failures expose a scoped retry action.

### Teams messaging and native MCP authentication

Normal Admin → Connections configures messaging `tenantId` and optional `clientId` in
`teams-messaging.json`. Its Graph-mode `TeamsOAuthCredential` owns selected-account
sign-in, Graph consent and renewal independently of any MCP endpoint or credential.
The shared pending-flow lifecycle labels messaging requests `Teams messaging`; its
server-side native completion owns success. Messaging settings never mutate MCP config.
See [channel routing](server-architecture.md#teams-connection-routing-and-consent).

The separately configured `Microsoft Teams` MCP integration uses a host/resource
credential owner shared by sign-in and AI tool callers. Native MCP sign-in verifies
`initialize` and `tools/list` before account publication. Each MCP HTTP request acquires
a native token, including demand renewal and explicit HTTP401 renewal. Its HTTPS
endpoint requires a concrete tenant; sign-in requests identity and Teams resource scopes.
Rust stores refresh credentials in the OS vault; TypeScript stores account metadata under
`dataDir/teams-auth/<fingerprint>`. Copilot-cache credentials are never imported.
Cancellation/disposal prevents late sign-in, connection or request publication.
Container self-chat authentication retains its separate native owner and lifecycle.

### Teams MCP in Copilot sessions

First and follow-up chat turns supply `onMcpAuthRequest` plus
`managedMcpAuthServers` (exact configured name/URL pairs) to `RequestRunner`.
Managed Teams requests acquire native access-token snapshots; runtime OAuth
login never runs for those servers. Host-injected tokens stay ephemeral,
independent of runtime OAuth storage. Unknown scopes require explicit consent
rather than source fallback. The callback and tokens are excluded from invocation logs.

The SDK hook is session-wide. Startup passes the shared pending manager to chat
executors only when the default-off, restart-required `mcpOauth.enabled` setting is
true. Both initial and follow-up turns then provide the generic OAuth callback.
Without that callback, managed Teams token requests still work, while unmanaged
requests are cancelled without CoC-initiated runtime login or proactive probing.
When enabled, unmanaged requests are cancelled at the host boundary and delegated
to the same session's runtime OAuth login; initial sign-in and demand refresh retain
runtime ownership. Readiness, cancellation and deadlines are invocation-scoped.
Partial name/URL matches fail closed. `RequestRunner` omits `mcpOAuthTokenStorage`,
retaining persistent generic OAuth in normal `copilot-cli` mode and isolated
in-memory OAuth in SDK `empty` mode. Runtime regression fixtures verify restart
reuse, refresh and host-token isolation through the native store; token JSON files
alone do not prove vault state. Sessions without managed servers retain their
provider-owned path.

## OAuth Auto-Refresh (Background)

When `mcpOauth.autoRefresh.enabled` is true (disabled by default, restart required; see [admin-config.md](admin-config.md)), a background loop runs every 5 minutes against `~/.copilot/mcp-oauth-config/`: it dedups the duplicate entries the SDK accumulates per `serverUrl` and refreshes AAD tokens within 10 minutes of expiry. The server passes the configured native Teams URLs as `skipServerUrls`, so that resource is excluded from both operations. Cached scopes pass through `sanitizeRequestScope`, which drops `<resource>/.default` when other scopes for the same resource exist (AAD rejects that combination with HTTP 400); `offline_access` is then appended so refresh tokens keep rolling.

Node owns scheduling, scope policy, deduplication and Copilot-cache persistence. It calls `coc-native.exchangeMicrosoftRefreshToken` for the bounded Rust `auth` exchange, then writes access-token expiry, returned scopes and the rotated refresh token, retaining cached scopes/token when replacements are omitted. No native credential-store import is involved.

Only typed `invalid_grant`, `interaction_required`, and `consent_required` rejections with HTTP status below 500 delete the cache entry. Other failures, including request-shape errors, malformed responses and timeouts, retain it. Logs include safe error codes, HTTP status and rejection categories, never provider bodies or tokens. Interval and window are hardcoded. Implementation: `packages/coc-mcp-oauth/src/copilot/refresher.ts`; the server starts it from `packages/coc/src/server/mcp-oauth/mcp-oauth-infrastructure.ts`.

## Token Stores Package

`@plusplusoneplusplus/coc-mcp-oauth` (`packages/coc-mcp-oauth`) owns the provider-neutral `McpOAuthTokenStore` interface (status, access token, clear, optional maintenance), the Copilot store (`createCopilotMcpOAuthStore`, cache reader + refresher), read-only Claude Code and Codex stores, and `McpOauthManager` for pending sign-in prompts. It depends only on `coc-core` and `coc-native`. The server keeps the routes, startup wiring and the Copilot SDK login helper (`mcp-oauth-initiator.ts`) in `packages/coc/src/server/mcp-oauth/`, whose `index.ts` re-exports the package.

Claude Code and Codex refresh their own tokens, so their stores only read status and tokens and `clear` edits the file. Both key entries `name|sha256(JSON{type,url,headers})[:16]`.
- Claude Code (`createClaudeMcpOAuthStore`): the `mcpOAuth` map in `<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json`; on macOS first the Keychain item `Claude Code-credentials` (suffix `-<sha256(configDir)[:8]>` with `CLAUDE_CONFIG_DIR`), account `$USER`. `expiresAt` is ms; an empty `accessToken` stub means not signed in.
- Codex (`createCodexMcpOAuthStore`): the OS keyring (service `Codex MCP Credentials`, account = key with type `http`) on macOS/Linux, else `$CODEX_HOME/.credentials.json` (default `~/.codex`). Windows keyring tokens (an encrypted file keyed from Credential Manager) are not readable.
- OS secrets are read natively in `coc-native` (`rust/core/src/mcp_oauth/`): `/usr/bin/security find-generic-password` on macOS, the Secret Service over D-Bus by `service`/`username` on Linux (what `secret-tool lookup` matched), nothing on Windows; 5 s timeout, 10 s per-store cache; any failure falls back to the file.

## Invariants

- Never expose secrets (`env`, headers, full `args`) through the list endpoint; only the detail endpoint exposes env keys (masked) and full args.
- The allow-list is name-only — the effective server set is re-resolved at run time.
- File watching is intentionally avoided; clients drive cache invalidation with `?forceReload=true`.
