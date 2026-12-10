# CoCContainer Architecture

CoCContainer is a thin gateway that aggregates many CoC agents behind one endpoint. It serves the dashboard SPA, proxies API calls to the right agent, and bridges Teams and WhatsApp. Paths are relative to `src/`.

## Flows

| Flow | Path |
|------|------|
| Browser chat to agent | Browser → WebClientBridge → `wsRelay.sendToAgent()` → AgentManager → agent |
| Agent event to browser | Agent → AgentManager → `wsRelay.emit('message')` → WebClientBridge → browser |
| Teams chat to agent | TeamsBot poll → TeamsBridge → `wsRelay.proxyToAgent()` → AgentManager → agent |
| Agent reply to Teams | Agent → AgentManager → `wsRelay.emit('message')` → TeamsBridge → TeamsBot send |
| Teams `/command` | TeamsBot poll → TeamsBridge → TeamsCommandExecutor (local) → TeamsBot send |
| Chat streaming | `/api/agent/:agentId/processes/:id/stream` is a transparent SSE proxy; bridges are not involved |

## Modules

| Module | File | Purpose |
|--------|------|---------|
| ContainerRuntime | `server/runtime.ts` | Composition root; wires all services |
| Server | `server/index.ts` | HTTP server, SPA, routes |
| AgentManager | `inbound/agent-manager.ts` | Owns every agent connection: call-home (`handleConnection()`, requests back via `proxyRequest()`) and outbound (`connectOutbound()`, `sendOutbound()`); emits `agent-event` |
| WebSocketRelay | `proxy/ws-relay.ts` | Central bus (`wsRelay`). Agent events go out via `emit('message')`; bridges reach agents via `proxyToAgent()` (HTTP) or `sendToAgent()` (WS). Holds no connections |
| AgentProxyClient | `server/agent-proxy-client.ts` | Per-agent API routing transport |
| WebClientBridge | `proxy/webclient-bridge.ts` | Browser WebSocket clients |
| SSE relay / HTTP proxy | `proxy/sse-relay.ts`, `proxy/http.ts` | Transparent proxies |
| Tunnel / SSH bridges | `proxy/tunnel-bridge.ts`, `proxy/ssh-bridge.ts` | Local proxies for dev tunnel and SSH agents |
| AgentHealthMonitor | `server/health-monitor.ts` | Periodic agent health checks |
| AgentStore | `store/agent-store.ts` | Agent registry persistence |
| TeamsBridge | `messaging/teams-bridge.ts` | Teams via TeamsBot (MCP or Graph transport) |
| TeamsCommandExecutor | `messaging/teams-command-executor.ts` | Local slash commands |
| WhatsApp bridge | `messaging/whatsapp-bridge.ts` | WhatsApp delivery |
| Messaging store | `messaging/messaging-store.ts` | SQLite store of sent and received messages |

## Teams

- Slash commands run locally and never reach agents or the relay: `/list agents`, `/list repos`, `/select repo <name|#>`, `/list topics`, `/create topic`, `/select topic <id|#>`, `/help`. Per-user selection is in memory.
- Credentials come from `ContainerRuntime.getTeamsCredential()`: one host-owned native `TeamsOAuthCredential` shared with the auth controller, with native demand renewal and no bridge token cache. Verified native identity pins opaque MCP tokens. Graph mode keeps Graph OAuth scopes.
- Sign-in: `POST /api/container/messaging/teams/auth/start` returns the authorization URL; `GET .../auth/status` reports completion or sanitized errors; `POST .../auth/cancel` cancels. Native OAuth owns the localhost callback, PKCE, and token exchange. Verified sign-in (re)starts the bridge; logout stops it before deleting the exact SDK credentials. Shutdown and auth config changes dispose the credential.

## Principles

- All inter-component traffic goes through the relay; AgentManager alone owns connections.
- WebClientBridge and TeamsBridge are symmetric subscribers.
- Minimal business logic; every component handles N agents.
- External platforms receive only final content, not streaming chunks.
