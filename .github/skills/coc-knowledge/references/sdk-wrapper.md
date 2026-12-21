# CoC agent providers (`coc/src/agents`)

Provider-agnostic AI agent SDK for CoC. Manages AI session lifecycle, MCP server configuration, model registry and metadata, reasoning-effort resolution, folder trust, and provider quota snapshots where the backend exposes them. Backends behind one `ISDKService` interface: **Copilot** (CoC's own client for the pinned Copilot CLI runtime, `copilot-cli/client.ts`), **Codex** (optional `@openai/codex-sdk` plus the bundled `@openai/codex` CLI for quota/model-catalog RPCs), **Claude** (CoC's own client for the Claude Code CLI, `claude-cli/query.ts`, no SDK package; the pinned CLI binary packages `@anthropic-ai/claude-agent-sdk-<platform>` are optional dependencies), and any **ACP** agent (Agent Client Protocol v1 over stdio, no SDK dependency).

Package: `@plusplusoneplusplus/coc` (subpath export `@plusplusoneplusplus/coc/agents`; the separate `coc-agent-sdk` package was folded into coc in layer 5 step 8)
Location: `packages/coc/src/agents/` (tests in `packages/coc/test/agents/`, vitest project `agents`)
Forge imports directly from this package.

## Files

| File | Purpose |
|------|---------|
| `copilot-sdk-service.ts` | Copilot facade: agent SDK lifecycle and selected one-shot transport |
| `copilot-http/` | Buffered direct completions: credentials, endpoint policy and deadlines here; bindings, bodies, catalog, HTTP and parsing in coc-native `copilot_http` (Rust) |
| `codex-sdk-service.ts` | `CodexSDKService` — optional Codex backend. Turns run on `codex app-server` via coc-native's `CodexAppServerClient` (the SDK's `codex exec` has no mid-turn input); `steerSession` sends `turn/steer` to the session's running turn and returns false when none is live. Reply text streams token by token from `agent_message.delta` into `onStreamingChunk`; a completed agent_message whose deltas were sent adds only a missed tail. |
| coc-native `CodexAppServerClient` (`src/codex-client.ts`, Rust `rust/core/src/codex/client.rs`) | One `codex app-server --listen stdio://` process speaking the SDK's `startThread`/`resumeThread`/`runStreamed` shape and emitting exec-style events (`thread.started`, `item.*`, `turn.*`; `turn/plan/updated` becomes a `todo_list` item, `thread/tokenUsage/updated` `last` sums into `turn.completed` usage, `item/agentMessage/delta` becomes `agent_message.delta`). Rust owns the process, thread loading, turn start, translation, steering, interrupts and restarts; the TypeScript wrapper resolves the spawn per turn and turns the output callback into an async generator. Threads stay loaded on the process; a changed thread config (`mcp_servers`, plus a turn's `codexThreadConfig` such as `features.async_compaction`) restarts it. A no-tools turn with `codexThreadConfig` and no warm client gets its own short-lived process, so the shared client never carries it. `steer` uses `turn/steer` with `expectedTurnId`; abort (or a consumer that stops reading) sends `turn/interrupt` (5s grace). `idleClose` stops the process when no turn runs (cold turns). Server-to-client requests are refused on the wire (approvals are `never`). |
| `claude-sdk-service.ts` | `ClaudeSDKService` — optional Claude backend. Turns stream input through `ClaudeInputGate`; `steerSession` pushes a `priority: 'next'` user message into the running turn's gate and returns false once the turn has a terminal signal or ended. A steer that misses a tool step runs as a follow-on turn inside the same invocation. |
| `acp/acp-sdk-service.ts` | `AcpSDKService` — generic ACP v1 client driven by an `AcpAgentSpec` (command, args builder for model/effort, model listing, install hint); `registerAcpSDKService(spec)` registers it under `spec.provider`. The protocol side of each turn is coc-native's `AcpTurn` (Rust `acp::client`): spawn, handshake, session, MCP server list, prompt blocks, update translation, permission request shapes and option choice; TS keeps timers, usage tracking, the tool bridge registration, `ToolCall` records and the permission callback. Each turn is cold: spawn, `initialize`, `session/new` or `session/load` (replayed history is dropped), `session/prompt`, kill. Maps message chunks, tool calls (start/progress/complete/failed), `usage_update` (overridden by an optional `spec.trackUsage(sessionId, launch)` reader, which is also polled mid-turn for `onTokenUsage`; its optional `compactions()` feeds `onCompaction`) and `session/request_permission` (via the Copilot-shaped `onPermissionRequest`, deny by default); CoC tools reach the agent through the LLM-tools MCP bridge: the `/mcp` Streamable HTTP endpoint when the agent advertises `mcpCapabilities.http`, else the stdio bridge child. Does not host fs/terminal for the agent. `softAbortSession` sends `session/cancel` (kill after 5 s); `abortSession` kills; steer returns false; rewind/compact/fork are unsupported. `isAvailable` probes the ACP handshake (`probeAcpAgent`). Tests run against coc-native's `rust/core/tests/fixtures/acp_turn/mock-agent.mjs`. |
| `acp/freehand-provider.ts` | Freehand (`freehand-ai`, macOS/Linux/WSL) as an ACP agent: spawns `freehand [--model M] [--effort E] acp` (`COC_FREEHAND_PATH` overrides the binary), lists models via `freehand models`, reads token usage from the `model_call` records its session journal (`$FREEHAND_HOME/sessions/<id>/log/journal.jsonl`, default `~/.freehand`) gains during the turn (`acp/freehand-usage.ts`; Freehand sends no ACP usage and calls MCP tools through its single bash tool), registered under `freehand` by `registerFreehandSDKService()`. CoC gates it with `freehand.enabled` (default off); it has no npm install, quota, rewind or compaction, and its CLI resume command is `freehand --resume <id>`. |
| `sdk-service-interface.ts` | `ISDKService` provider-agnostic contract; `TransformOptions`/`TransformResult`; selected data contracts are generated from coc-native Rust |
| `sdk-service-registry.ts` | `SDKServiceRegistry` — named-provider registry |
| `testing/` | Shared vitest-free `ISDKService` mock (`createMockSDKService` + presets); `./testing` subpath export |
| `request-runner.ts` | `sendMessage`/`transform` execution: session creation, MCP wiring and [host-token routing](mcp-settings.md#teams-mcp-in-copilot-sessions), permissions, streaming |
| `copilot-coc-tools.ts` | `registerCopilotCocTools()` / `isCocToolPermissionRequest()` — Copilot wiring for the `coc_llm_tools` MCP bridge (see *CoC LLM Tools over MCP*) |
| `stream-error-guard.ts` | `isStreamDestroyedError()`/`isConnectionDisposedError()` (classify a broken JSON-RPC stream) |
| `session-manager.ts` | Active session tracking, cancellation, and steer targets (`attachSteerTarget`/`steer`): only the running streaming turn of a session accepts a steer; `CopilotSDKService.steerSession` goes through it |
| `streaming-session.ts` | Streaming orchestrator (`StreamingSession.run()`). Each session event goes to coc-native's `createCopilotTurn` (Rust `copilot/turn.rs`), which decides text, usage, compaction events, tool calls and settling; this class runs the actions (timers, session calls, `SessionTelemetry`, todo reads). `steer()` sends `mode: 'immediate'` and returns false once settling; while a steered `user.message` is outstanding, `session.idle` defers settle (turn-end grace timer is the fallback), so an accepted steer is answered in the same run |
| `turn-engine.ts` | Shared turn lifecycle: timers, caller abort-signal linking, usage polling, compaction notifications, and cleanup |
| `idle-watchdog.ts` | `IdleWatchdog` — shared idle + wall-clock timers used by every provider; `idleTimeoutErrorMessage()` is the single error text |
| `session-telemetry.ts` | Token usage accumulation, tool-call tracking |
| `copilot-cli/client.ts` | `CopilotCliClient` / `CopilotCliSession`: CoC's Copilot client over the native `CopilotCliConnection` (replaces `@github/copilot-sdk` in this package) |
| `copilot-cli/types.ts` | Permission, session event, MCP auth and user input types of that client |
| `sdk-client-factory.ts` | Per-request `CopilotCliClient` creation: cwd validation, folder trust, `resolveCopilotCli` launch |
| `sdk-esm-loader.ts` | Dynamic ESM import helper for the Codex SDK and the Claude SDK transcript helpers (webpack-safe `new Function` indirection) |
| `types.ts` | `SendMessageOptions`, MCP configs, permissions and tool contract; selected shared data types come from coc-native Rust |
| `model-registry.ts` | Static model definitions and context-window fallbacks; SDK model-list client helper |
| `provider-model-resolver.ts` | `resolveModelForProvider` — provider-aware override validation/coercion |
| `model-metadata-store.ts` | Runtime model metadata snapshot initialized from the SDK |
| `coc-native/src/shared-models.ts` | Rust model contracts and server reasoning capability/selection; dashboard uses coc-shared's TS reasoning with generated types |
| `model-context-tier.ts` | `getCopilotContextTierForModel` / `getCopilotLongContextPromptLimit` |
| `claude-model-catalog.ts` | `findClaudeCatalogModel` — maps configured Claude ids (CLI aliases, dotted, dashed, provider-default sentinels) to CLI catalog entries via exact, dashed-normalized, and family (id/name/description) matching |
| `effort-tier-defaults.ts` | Per-provider effort-tier defaults (`very-low`/`low`/`medium`/`high` → model + reasoning effort) + stored-config merge. Copilot uses `medium` reasoning for all tiers (`gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`). Codex Medium uses `gpt-6.1-sol`; High uses `gpt-6-astra`; Low uses `gpt-6.1-terra` with `medium` reasoning; Very-Low uses `gpt-5.6-luna` with `xhigh` reasoning. Claude uses CLI aliases `haiku`/`sonnet`/`opus`/`fable` (`high` → `fable`), with no pinned effort for Haiku. |
| `mcp-config-loader.ts` | Loads/merges MCP config from `~/.copilot/mcp-config.json`, workspace `.vscode/mcp.json`, request options |
| `trusted-folder.ts` | Pre-registers working directories in `~/.copilot/config.json` |
| `image-converter.ts` | Image detection + data-URL/base64 conversion |
| `tool-call.ts` | `ToolCall`, `ToolCallStatus`, `ToolCallPermissionRequest`, serialization types |
| `coc-native` model types | Rust-generated `ModelInfo`, billing, capabilities and reasoning/delivery unions |
| `logger.ts` | `initSDKLogger` / `resetSDKLogger` / `getSDKLogger` |
| `llm-tools/coc-tool-runtime.ts` | `CocToolRuntime` — provider-neutral runtime over a per-invocation `Tool<any>[]` |
| `llm-tools/bridge-server.ts` | `CocToolBridgeServer` + `cocToolBridgeServer` singleton — registers runtimes with the native loopback server (coc-native `NativeCocToolBridgeServer`, `rust/core/src/mcp_bridge`) |
| `llm-tools/tool-script-runner.ts` | `runToolScript()` — `run_tool_script` engine (worker, call budget, depth, abort, nested events); worker source in `tool-script-worker.ts` |
| `llm-tools/bridge.ts` | `coc-llm-tools-mcp` — standalone stdio MCP server (child process) |
| `llm-tools/mcp-config.ts` | `buildCocLlmToolsMcpConfig()` + bridge-path resolution + name/env constants |
| `index.ts` | Public API surface |

### WSL chat image transport

Copilot, Codex and Claude use host-native runtimes. `wsl-image-attachments.ts`
prepares image-bearing turns before initial or resumed inference: resolve the
workspace distro, reject foreign-distro UNC paths, translate Linux paths and cwd
to host UNC paths, and retain Windows upload paths. It checks readable, nonempty
regular files up to 10 MiB and rejects symlinks. Files stay at their admitted
per-turn paths; transport creates no copies or staging directories. Native turns and Copilot's non-image attachment restrictions retain their
existing behavior. Copilot also requires catalog vision support for the explicit
selected model.

## SDKServiceRegistry

`sdkServiceRegistry` registers `ISDKService` instances under `copilot`, `codex`, `claude`, or `freehand`; callers use `getOrThrow(provider)`. Each key has `<NAME>_PROVIDER` and `SDK_PROVIDER_<NAME>` constants. `CopilotSDKService.getInstance()` re-registers the singleton when absent. Hosts can register explicitly constructed providers, including a typed-configured Copilot instance.

### Selectable model catalogs

`server/agent-providers/agent-providers-routes.ts` reads each provider's SDK catalog,
including Copilot, through a single-flight cache. Routes use the server's resolved
Copilot service when supplied, preserving its configuration and test injection.
Successful lists refresh after five
minutes; failed or empty discovery retries after thirty seconds and retains the last
successful list. ExtensionService's explicit model refresh clears the cache. A host
without a Copilot service can read the startup metadata snapshot; the static registry
supplies context-window fallbacks, not selectable models.

## CopilotSDKService Architecture

A **facade singleton**; all logic lives in collaborators: `createSdkClient` (client creation), `RequestRunner` (sendMessage/transform), `SessionManager` (tracking/abort), `StreamingSession` (on the native Copilot turn), `SessionTimerManager`, `SessionTelemetry` (tool calls), `fetchModelsFromClient` (model listing).

### CoC's Copilot client

`copilot-cli/client.ts` speaks to `copilot --headless --no-auto-update --stdio`
(Content-Length JSON-RPC, protocol 3) through `coc-native`'s
`CopilotCliConnection`, sending what the pinned SDK sent (recorded from real
turns): `connect` (Entra + task kinds), `session.create` / `session.resume`
(`sessionWireParams`: the SDK's field list and renames such as
`configDirectory` -> `configDir`; handlers stay local, unknown keys are dropped),
`session.send`, `session.abort`, `session.model.switchTo`, `session.detach`
(two tries) and `runtime.shutdown`. Every other call goes through the `rpc`
proxies (`session.rpc.a.b(p)` -> `session.a.b` with `sessionId`). Permission
prompts and MCP OAuth arrive as `session.event`s and are answered by RPC (a
throwing permission handler answers `user-not-available`); `userInput.request`
is the only CLI request. There is no `sendAndWait`: turns are `send` plus
events until `session.idle`. `createClient` fails while `isAvailable()` is
false, and `start()` refuses a missing working directory before spawning.
Session calls never restart a stopped CLI (they reject once the session is
disconnected); a failed `start()` can be retried. `stop()` detaches sessions,
sends `runtime.shutdown`, closes stdin and waits up to the shutdown timeout for
the runtime to exit on its own (it writes session state on the way out), then
kills it. The agent providers do not use `@github/copilot-sdk`: it pins the
`@github/copilot-sdk-<platform>` runtime packages as optional dependencies.
`coc` keeps the SDK only as the canvas extension API
(`@github/copilot-sdk/extension`, resolved for extension hosts). Tests: `test/copilot-cli/client.test.ts` (fake connection) and
`test/copilot-sdk-wrapper/sdk-runtime.test.ts` (real pinned runtime with a
scripted BYOK model: tool + permission, resume, model switch, abort, errors);
`COC_COPILOT_MCP_AUTH_RUNTIME=1` runs MCP OAuth against the real runtime.

### Per-session client isolation

Copilot requests create fresh session objects. Cold requests own their client process; warm-scoped requests borrow the client managed by `WarmClientRegistry`. `RequestRunner` supplies the resolved `workingDirectory` in session options for create, resume and resume fallback, independently of client defaults or saved session metadata. Explicit empty skill/discovery roots clear the request's retained contribution on resume. The host restores sandbox paths before building tools or invoking the SDK.

`StreamingSession` drains a pending native compaction after idle or turn-end grace
before releasing the per-request session. Compaction suppresses idle expiry; the
request's wall-clock cap and cancellation still apply. Terminal events update the
timeline and post-compaction context counts before settlement. An interrupted
attempt reports failure before event unsubscription.

### Canvas extension ownership

`RequestRunner` leaves `requestExtensions`, `requestCanvasRenderer` and
`enableConfigDiscovery` unset on create, resume and fallback, retaining the SDK's
default-off extension/config discovery. Explicit `requestExtensions: true` loads
repo `.github/extensions` and user extensions under `COPILOT_HOME` (default
`~/.copilot`), independently of renderer opt-in. An overridden home excludes the
real-home user directory from native discovery; CoC discovery uses the real home.

Native canvas tools require `requestCanvasRenderer: true`. CoC's three-tool bundle
works with both native surfaces off, without same-name tool exclusions.
`copilot-native-loader.test.ts` replays a recorded catalog by default;
`COC_CANVAS_COPILOT_RUNTIME=1` uses the pinned SDK runtime to verify both scopes,
renderer states, home isolation, and a complete loopback-model turn. These offline
BYOK clients disable logged-in-user authentication and supply an explicit SDK
path and launch provider when testing native extensions.

### Copilot CLI spawn resolution

`sdk-client-factory.ts`: `resolveCopilotCli()` prefers
the SDK runtime at `@github/copilot-sdk-<platform>/prebuilds/<platform>/copilot-runtime`,
then falls back to the JavaScript `@github/copilot/index.js` entry and standalone
native `@github/copilot-<platform>-<arch>` package. It rewrites `app.asar` paths
to `app.asar.unpacked`. An installed standalone CLI cannot displace the pinned SDK
runtime.

- `index.js` under Electron: `<node runtime> index.js` (system node preferred, else the Electron binary with `ELECTRON_RUN_AS_NODE=1`); under plain Node, this process's Node runs it.
- Native layouts: the unpacked binary is spawned **directly** (`buildCopilotNativeLaunch`; the client appends `--headless --no-auto-update --stdio`) under both Electron and plain Node.
- No runtime installed: `createSdkClient` throws `Copilot CLI runtime not found`.

The resolved spawn mode (`system-node | electron-node | native-binary`) is recorded and appended to `getAccountQuota` errors.
Copilot child processes receive `COPILOT_AUTO_UPDATE=false` through the launch environment, keeping the installed CLI version in use without changing the host process. The SDK and CLI pins are recorded in [monorepo.md](monorepo.md).

CoC-created child processes default `COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE` to `allow_unbound_scopes` for Entra MCP compatibility. This relaxes broker resource binding for every MCP server in that child, not authentication or consent. Explicit client environment values take precedence over host values and the default, including Electron/native launches; the host environment is not mutated.

`CopilotSDKService.createClient` supplies `CopilotClientOptions.entra.clientId`
from `coc-native`'s `DEFAULT_MICROSOFT_CLIENT_ID` (the native Teams sign-in
registration) for its runtime client. SDK 1.0.34 requires this connection-level
registration for built-in Entra sign-in and token renewal, shared by sessions
for Settings OAuth, chat MCP and native canvas MCP. The generic `createSdkClient`
factory preserves caller-supplied `entra` unchanged and omits registration when
unspecified, including service and direct-HTTP credential probes.
Runtime authentication and consent remain runtime-owned.

### SDK credential fallback

`cli-stored-token.ts` preserves explicit environment credentials and in-process authentication.
For SDK service clients with a CLI config file, a bounded session-free runtime probe
preserves keyring authentication. If the runtime reports `gh-cli` or no auth, the selected
CLI account's exact `authTokens` entry (then `copilotTokens`) supplies `gitHubToken`;
an absent token leaves runtime gh fallback intact. Invalid config or tokens fail visibly,
without trying other accounts or retrying rejected credentials. Probe clients stop on
every outcome; credentials and client environments are excluded from factory logs.
SDK file fallback uses `readCliAccountToken`; native direct HTTP lookup preserves the same exact-account token precedence, with Copilot token-family validation in TypeScript.

### Account quota contract

`IAccountQuotaSnapshot.remainingPercentage` is a **0-1 fraction** for every provider; the dashboard, auto-provider router, and quota pause watcher all read it that way. The Copilot CLI's `account.getQuota` RPC reports it on a 0-100 scale, so `CopilotSDKService.getAccountQuota()` divides by 100 and clamps it through `normalizeCopilotAccountQuota`. Codex and Claude build fractions directly. `usageAllowedWithExhaustedQuota` means the provider lets usage continue past the limit; the AI Provider page's quota cell shows an `Overage allowed` caption for it, adding `(N over)` when `overage > 0`.

### Tool inventory and telemetry

`SendMessageOptions.onToolInventory` receives a descriptor-only startup snapshot. `tool-inventory.ts` bounds descriptors to 512 tools / 1 MiB, clones JSON schemas, and marks omissions partial. Capture excludes handlers/configuration and invocation history. Missing discovery reports unavailable; callbacks are awaited and turn cancellation suppresses late delivery.

Copilot initializes the active session catalog after mode/model setup and reads `getCurrentMetadata` before inference. `initializeAndValidate` resolves only after every MCP server connects or is given up on (the runtime itself waits up to 60 s before the first model call), so the deadline (`COPILOT_TOOL_INVENTORY_TIMEOUT_MS`, 65 s) sits just past the runtime's wait and adds no turn latency; metadata read before initialization is empty. MCP completeness remains partial. Claude captures the first `system/init` frame before delivering response frames. Native and external MCP names have partial metadata; only advertised CoC bridge names receive descriptions/schemas from that invocation's `CocToolRuntime`. Missing init/catalog reports unavailable; later init frames do not refresh the snapshot.

Codex's turn stream (app-server, translated to the SDK's exec-style events) exposes startup/invocation events without an initialized tool catalog. Each turn reports all categories unavailable on its first runtime frame, after notifying the thread ID when present and before delivering response/tool events; quiet streams report unavailable at completion. Configured bridge tools and invocation history never substitute for discovery. Persistence rejection aborts the runtime and releases the per-turn bridge.

`SessionTelemetry` normalizes streaming tool events into the shared `ToolCall` / `ToolEvent` contract. `parentToolCallId` is preserved from either the start or terminal SDK event; a terminal event supplying or correcting the parent updates the stored `ToolCall`, keeping sub-agent descendants reconstructable from both live timelines and persisted `toolCalls`.

`tool-result-images.ts` preserves inline raster screenshots as one canonical MCP `{ content: [...] }` JSON string in both `ToolEvent.result` and persisted `ToolCall.result`. Copilot captures native `binaryResultsForLlm` and `contents`; Claude normalizes mixed text/image arrays, including Anthropic base64 `source`; Codex retains mixed MCP content rather than extracting text alone. Duplicate native image representations are collapsed. Text-only formatting stays unchanged; omitted binary data, unsupported MIME types, file paths and external attachment URLs are not resolved or read.

Copilot's `tool.execution_progress` maps to the optional provider-neutral `tool-progress` `ToolEvent`, carrying one `progressMessage` for a call that is still running. `recordToolProgress` drops a blank message, an unknown or already-settled call, and a repeat of the message already shown, keeping only the latest value on the `ToolCall`; completion or failure clears it. Providers without progress events emit neither the event nor the field. `BaseExecutor` applies it to the buffered running tool snapshot in place — no new timeline item — emits the `tool-progress` process event, and lets the throttled flush persist it so a reconnect restores the running row.

## One-shot `transform` primitive

### Contract and readiness

`transform(input, options)` returns `{ success, text, error?, effectiveModel?, tokenUsage? }`; MCP defaults off and permissions default denied. `isTransformAvailable(options?)` checks the selected transform path; `isAvailable()` checks agent readiness. Admin → Configure → AI & Execution exposes `copilot.transformTransport` (`direct` default or `sdk`, restart required). Server startup configures the shared Copilot service before one-shot consumers capture it. Embedders can supply typed `CopilotProviderConfig`. SDK mode creates a fresh session; direct mode consumes supplied text with an explicit model.

### CLI credentials

Direct HTTP defaults to `cli-config` with `active-cli-account`. TypeScript resolves
`COPILOT_HOME/config.json` or `~/.copilot/config.json`; native
`auth::github` owns bounded JSONC parsing, exact account/token lookup (`authTokens[host:login:github].token`,
`authTokens[host:login].token`, then `copilotTokens[host:login]`),
same-account Windows Credential Manager/macOS Keychain reads and explicit
`gh auth token` execution. Each request reads anew through
`readGitHubCredential` with isolated cancellation. Rust's GitHub contracts and
platform bounds belong in [native instructions](../../../../packages/coc-native/AGENTS.md#github-authentication).

Only absent/null/empty file tokens permit OS lookup; nonempty invalid tokens,
config errors and vault failures are terminal. Linux config reads are file-only.
TypeScript retains Copilot allowed token-family checks, endpoint authorization,
environment and custom resolvers. Typed embedding credentials also support
explicit `copilot-cli`, whose short-lived SDK client reads `account.getCurrentAuth`
and the exact matching `account.getAllUsers` token without an agent session.
CLI metadata selects an account, not verified identity. Credentials have no
SDK-owned persistence, expiry or refresh, and other accounts/ambient tokens
never serve as native fallback sources.

### Direct HTTP

Exported `CopilotHttpClient.complete()` supports ordered text, both buffered wire APIs, and reviewed bindings: `gpt-6-luna` and `gpt-5.4-mini` Responses and `gpt-4.1` Chat Completions, with explicitly listed reported identities. Catalog metadata validates bindings; absent endpoint metadata remains unknown. Known public/enterprise hosts are allowlisted. One deadline covers credentials, catalog waiting and inference; redirects and byte-limit violations fail. Embedders can inject bindings, endpoint policy, fetch and clock. Direct mode rejects ambient MCP, agent options, BYOK and offline configuration without retries or fallback.

### Diagnostics and lifecycle

`TransformResult` adds stable `DIRECT_*` errors, dispatch status/request ID on failure, and typed `providerDiagnostics` on success. Verified logical models retain raw reported identity. Missing shared usage/cache fields remain unavailable; known totals stay in diagnostic `tokenCounts`. Nano-AIU units stay separate from cost. Bounded five-minute metadata caches include endpoint/account/credential identity; waiters cancel independently. Identity changes, 401 and cleanup invalidate caches. Cleanup aborts HTTP work; disposal prevents new calls. Permission callbacks are accepted without invocation.

### Product policy

Decision readiness uses `isTransformAvailable`; `system_one` uses `gpt-6-luna` and retains validation, one semantic repair maximum and summed known usage. Provider/model/usage failures never trigger repair. Titles use `gpt-6-luna`, retain generation-based prewarm and reject model mismatches; PR ranking uses `gpt-4.1`. Text-only one-shot failures retain provider categories; attachments and agent/session work use established runtimes. Ordinary tests use local fixtures. Live tests require `COC_COPILOT_HTTP_LIVE=1` and the Copilot CLI login. Platform secure-store and packaged deployment behavior require independent verification.

## Strict session resume

`SendMessageOptions.sessionId` resumes the stored SDK session; on failure the adapter starts a fresh session and reports the replacement ID through `onSessionCreated`. With `strictSessionResume: true`, resume failure returns `success: false`, fires no `onSessionCreated`, and creates no session. CoC uses strict resume for stopped-chat continuations queued from `/api/processes/:id/message`, passing the cancelled turn's `sdkSessionId` via `ChatPayload.resumeSessionId`. On failure the executor records `metadata.stoppedChatResume = { resumable: false, reason: 'strict-resume-failed', ... }` and later `/message` requests reject with `409 SESSION_NOT_RESUMABLE`.

## CodexSDKService Architecture

Backed by the **optional** `@openai/codex-sdk` peer dependency. When absent, `isAvailable()` returns `{ available: false }` and `sendMessage()` returns an error result rather than throwing. No SDK module loads until the first `isAvailable()`/`sendMessage()`.

**Thread ↔ session mapping:** every CoC session ID maps to exactly one Codex thread, created on the first `sendMessage()` for the session and removed on abort or dispose.

**Authentication** is owned by the Codex SDK/CLI — CoC has no Codex auth store and no `/api/codex-auth/*` routes. Hosts may inject an optional `CodexAuthChecker` preflight gate:

```ts
registerCodexSDKService();            // SDK/CLI-owned auth
const svc = new CodexSDKService();
svc.setAuthChecker(() => ({ authenticated: true }));
sdkServiceRegistry.register(SDK_PROVIDER_CODEX, svc);
```

### CLI spawn resolution

Quota and model-catalog lookups spawn the `@openai/codex` CLI shipped as a dependency of `@openai/codex-sdk`; the bin path resolves at runtime relative to coc's agent providers, not from `PATH`, so a global Codex cannot silently change the app-server protocol version. `resolveCodexSpawn()` prefers the unpacked native binary (`resolveCodexExecutablePath()` → `app.asar.unpacked/@openai/codex-<platform>/…/bin/codex`) spawned **directly**, because in packaged desktop builds `process.execPath` is Electron and `@openai/codex/bin/codex.js` resolves inside `app.asar`. Falls back to `<node> codex.js` for normal CLI/global installs and dev-from-source.

### Quota

`getAccountQuota()` starts `codex app-server --listen stdio://` directly and issues `account/rateLimits/read` over that child's stdio (handshake `initialize` → `initialized` → read on `id: 2`, 10s timeout), capturing stderr so an early exit reports its real reason. It avoids `app-server daemon start` / `proxy`, which require the installer-managed standalone path under `~/.codex/packages/standalone/current/codex`.

`mapCodexRateLimitsToQuota` surfaces **both** rolling windows per limit entry: `primary` (~5h) and `secondary` (weekly) become snapshots keyed `five_hour` / `seven_day`, matching Claude's keys so the dashboard renders the same "5h"/"Weekly" labels. A window is skipped when absent or carrying a non-numeric `usedPercent`. With >1 entry in `rateLimitsByLimitId`, keys are prefixed by limit id (e.g. `codex-pro_five_hour`).

### Model catalog and reasoning levels

coc-native's `codexCatalogModels` (`rust/core/src/codex/service.rs`) keeps only `visibility: 'list'` models and normalizes `supported_reasoning_levels` against `REASONING_LEVEL_ORDER` — a hardcoded low→high list mirroring `ModelReasoningEffort` in the Codex SDK's published TypeScript declaration (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`). The intersection both sorts the catalog's arbitrary order and drops unknown levels, so a level the SDK adds is invisible in the UI until the list is extended — check it on every `@openai/codex-sdk` bump. `default_reasoning_level` is advertised only when it survives that filter.

Per-turn reasoning is passed to `startThread()` as `modelReasoningEffort`, matching the
published Codex SDK `ThreadOptions` contract.

### Compaction

`compactSession()` compacts a thread in place on its own fresh app-server, driven by coc-native's `compactCodexThread` (Rust `codex/rpc.rs`; quota uses `readCodexRateLimits` there too). After the handshake it issues `thread/resume` — **not** `thread/read`, which fails "thread not found" on a thread this app-server process never resumed — then `thread/compact/start` (`{ threadId }`), which rewrites the rollout JSONL under the same thread id and summarizes asynchronously.

Completion requires a `thread/compacted` notification or a `contextCompaction` `item/completed` with the exact thread ID; the snake-case item variant is also accepted. `thread/tokenUsage/updated` supplies context occupancy through `tokenUsage.last.totalTokens`, with a total-only compatibility fallback. The first occupancy is the baseline; the last is the reduced context. `tokensRemoved = max(0, first - last)`; `messagesRemoved` is always 0. Follow-ups resume the same thread. Custom instructions are ignored and warn-logged; `-32601` on `thread/compact/start` throws `CompactUnsupportedError`.

Compaction waits without a CoC timer for completion or RPC/process failure (exit, including stdio EOF). Settling stops the process tree; quota keeps its 10s deadline.

Compaction runs outside the active-session map: `abortSession()`, `cleanup()` and `dispose()` cannot cancel an in-flight compaction, and a silent live transport can wait indefinitely. Disposed services reject new compaction calls.

### CompactResult.contextUsage

`CompactResult` carries an optional `contextUsage: Partial<TokenUsage>` — context usage measured AFTER the rewrite — persisted by the compact route so the SPA meter drops immediately. Per provider: Copilot maps `HistoryCompactResult.contextWindow` (`@experimental`) onto all five token fields; Claude probes `handle.getContextUsage()` **before** `inputGate.close()` (closing the gate rejects in-flight control requests) and falls back to `{ currentTokens: boundary.post_tokens }`; Codex reports `{ currentTokens: <last tokenUsage frame total> }`. Omitted when nothing was measured, routing the caller onto its subtraction fallback.

### Skills and directories

`SendMessageOptions.pluginDirectories` (host-managed plugins) makes a session load exactly those folders and no natively installed CLI plugins; omitted keeps the provider's own loading. Claude: `plugins: [{type:'local',path}]` plus flag-level `settings` with `enabledPlugins: {id: false}` for every id in `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json` and the user/project/local `enabledPlugins`, and `syncClaudeAiPlugins: false` (`claude-plugins.ts`). Copilot: session `pluginDirectories`, then `session.rpc.options.update({ installedPlugins: [] })`; a rejected update fails the turn. Codex ignores it.

Codex thread options expose no `skillDirectories`/`disabledSkills`. CoC maps resolved skill directories and caller `additionalDirectories` to Codex `additionalDirectories`, always appending `~/.coc` (only when not already present, compared case-insensitively on Windows); caller paths are preserved verbatim. Selected skills stay path-based: resolved `SKILL.md` paths go into the `<selected_skills>` directive rather than inlined bodies.

### Permissions

Every SDK agent mode maps to `approvalPolicy: 'never'` and `sandboxMode: 'danger-full-access'` with network enabled, so Codex can read skill files and other allowed roots on hosts where the restricted workspace-write sandbox cannot initialize. The server normalizes chat `mode='plan'` to Ask before calling the SDK.

Ask-mode constraints use the shared `<coc-read-only-mode>` directive. File-write exceptions cover the plan file, attached note file, explicitly requested `.goal.md` files, and files outside the repository. PR approval is allowed; other repository changes require switching modes.

### Attachments

When `SendMessageOptions.attachments` includes files with supported raster extensions (`png`, `jpg`/`jpeg`, `gif`, `webp`), the adapter sends an input array of the prompt text plus `{ type: 'local_image', path }` entries in attachment order. Directories, non-images, and SVGs are ignored.

### Token usage

Mapped from `turn.completed.usage` into the shared `TokenUsage` shape: `inputTokens`, `outputTokens`, `cacheReadTokens` from `cached_input_tokens`, `cacheWriteTokens: 0`, `totalTokens`, `turnCount`. Codex has no native USD field; Forge estimates USD from the shared Copilot pricing table and populates native-first display cost fields.

Context-window fields are two-source. The native turn (`createCodexExecTurn`, coc-native `codex/exec_turn.rs`, given the registry window) seeds a fallback from the static `MODEL_REGISTRY` context window (`tokenLimit`) plus a per-turn `input_tokens + output_tokens` snapshot (`currentTokens`); after the stream settles, `enrichCodexContextUsage` overwrites both from the rollout `token_count` event (`codex-rollout-usage.ts`: `readCodexRolloutContextUsage` tail-reads the last ≤64 KB of `~/.codex/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl`, mapping `last_token_usage.total_tokens` → `currentTokens`, `model_context_window` → `tokenLimit`). Registry values survive only when the rollout read yields nothing; registry-unknown model + no rollout leaves both absent so the meter hides. Sessions root overridable via `COC_CODEX_SESSIONS_DIR`; paths cached per thread in `rolloutPathByThread`. Display metadata only. Breakdown fields (`systemTokens`, `toolDefinitionsTokens`, `conversationTokens`) stay absent.

### Tool-call normalization

Stream items are normalized into the shared `ToolCall` shape before reaching CoC process storage: `command_execution`/`commandExecution` → `shell`; `file_change`/`fileChange` → `apply_patch`; `mcp_tool_call`/`mcpToolCall` → the MCP tool name; `web_search`/`webSearch` → `web_search`; `dynamicToolCall` keeps the dynamic tool name unless it is an agent start/wait; `collabAgentToolCall` maps onto the dashboard's `task` / `read_agent` vocabulary. `item.started`, `item.updated`, and `item.completed` are all handled; a terminal update completes a stored call even without a distinct completion event.

For file changes the adapter snapshots dirty worktree files before the turn and enriches completed parameters with a best-effort unified `diff` when a workspace git root exists: clean files diff against `HEAD`, pre-dirty paths against their pre-turn snapshot, later changes against the previous snapshot. Paths may be repo-relative or absolute under the git root; absolute paths outside it are ignored. Display metadata only; failures fall back to `{ changes }`.

## ClaudeSDKService Architecture

Runs on CoC's own Claude client (`claude-cli/query.ts`, layer 5 step 7): `query()` speaks the Claude Code CLI's stream-json control protocol over the native `ClaudeCliConnection` (`@plusplusoneplusplus/coc-native`), with the same flags, environment markers (`CLAUDE_CODE_ENTRYPOINT=sdk-ts`, `CLAUDE_AGENT_SDK_VERSION` = the pinned SDK version, `CLAUDE_CODE_SDK_READS_SESSION_STATE=1`) and `initialize` fields (hooks as `hook_N` callback ids, system prompt) the pinned `@anthropic-ai/claude-agent-sdk` sends for the options CoC sets. CLI `can_use_tool` / `hook_callback` requests reach `canUseTool` and the hooks; `control_cancel_request` aborts their signal. As in the SDK, stdin stays open after the input stream ends until the run ends (a `result` with `session_state_changed: idle`, or 10 min after the result), the iterator ends on exit 0, an exit after an error `result` reads `Claude Code returned an error result: …`, an abort ends with `AbortError` `Claude Code process aborted by user`, and `return()` closes stdin and kills the CLI after 2 s. The CLI binary comes from the per-platform packages `@anthropic-ai/claude-agent-sdk-<platform>`, pinned at `CLAUDE_AGENT_SDK_VERSION` as coc optional dependencies (`claudeCodeBinaryPackages` / `resolveClaudeCodeBinary`, musl first on a musl Linux; packaged desktop builds pass the `app.asar.unpacked` path; the server's Claude install installs this machine's package at that version). `claude-cli/runtime.ts` `loadClaudeRuntime()` is the service's seam (tests mock it): it fails with `ClaudeCodeNotInstalledError` when no binary is installed (the service reports `{ available: false }` with install guidance). No `@anthropic-ai/claude-agent-sdk` JavaScript is loaded. Tests: `test/claude-cli/query.test.ts` against a scripted CLI and the real pinned CLI against a scripted Messages API.

### Streaming-input mode and background drain

Every turn runs in streaming-input mode: `buildClaudeInputChannel` builds an `AsyncIterable` prompt yielding one initial user message (plain string for text, base64 image blocks with attachments) and staying open until an explicit `close()` EOFs it. A single-shot string prompt EOFs stdin immediately, so the SDK applies a ~5s end-of-session grace and kills longer background work; holding stdin open lets Bash `run_in_background`, native `Agent`/`Task` subagents, and `backgroundTasks()` finish and the SDK re-invoke the model.

Only `text` blocks become response text; `thinking` blocks stay hidden except for the shared [thinking-only answer recovery](#thinking-only-answer-recovery). The native Claude turn (coc-native `claude/turn.rs`) runs it over main-agent blocks with normalized tool names and appends recovered text to response chunks before tool events. Subagent (`parent_tool_use_id`) messages do not affect recovery.

Chat turns register a `PostToolUse` hook, `stopAfterClaudeFollowUps`, that returns `{ continue: false }` after a main-agent `suggest_follow_ups` call (hook inputs with `agent_id` come from subagents and are ignored). The tool must be the last step, but Claude Code nudges a final step with no text ("Your previous response had no visible output…"), and the model then writes the answer a second time. Ending the turn at the tool result avoids that nudge and the extra model call; the turn still ends with a `success` result.

The native Claude turn tracks in-flight background tasks from the `type:'system'` stream: `task_started` (and a `run_in_background` tool use, and a `task_updated` patch with `is_backgrounded`) adds one, named by its task id and its tool-use id; a terminal `task_updated` status (`completed`, `failed`, `killed`) or a `task_notification` removes it; `task_progress` is informational. After each `result` the turn settles only when the set is empty; otherwise stdin stays open and iteration continues, accumulating re-invocation text and summing token usage into one combined `IInvocationResult`.

Settlement is gated on a **terminal signal** — a terminal assistant frame (nested `message.stop_reason: 'end_turn'`) or a `result` that deferred settle. The signal is held until the in-flight set is empty (re-checked after each `task_notification`/`task_updated` drain), so an early terminal frame never cuts off background work, and `tool_use`/`max_tokens`/refusal stop reasons are never terminal-success. `end_turn` settles immediately; a `result` is final only for its own turn, so the drain arms a quiet window (`CLAUDE_POST_DRAIN_SETTLE_GRACE_MS`, 30s) that any further frame cancels — only silence settles. This prevents a hang when the last task drains after a `result` with no re-invocation and no `session_state_changed: idle`.

A wall-clock drain cap (`CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS`, 60 min, `COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS` override, lowered by a smaller caller `timeoutMs`) is armed **only** while stdin is held for drain, so a no-background turn closes at its first `result` and arms no timer; a wedged task is bounded by the cap, which closes stdin and aborts. It stays well under `StaleTaskDetector`'s ~8h05m force-fail. Any abort (caller signal, `abortSession()`, or the cap) closes the input channel.

### System prompt

`SendMessageOptions.systemMessage` is delivered through the SDK's unified `systemPrompt` query option (the >= 0.1 surface; the option names `appendSystemPrompt`/`customSystemPrompt` are silently ignored by `query()` and must not be used). `mode: "append"` → `systemPrompt: { type: 'preset', preset: 'claude_code', append: content }`; `mode: "replace"` → `systemPrompt: content`; blank/absent content omits the field entirely. The system prompt is **session-invariant**: it is re-sent on every turn and sits at the front of the prefix, so any byte that varies by mode or by turn invalidates the whole conversation's cached prefix. Session-invariant executor content (admin global prompt, the shared `.github/coc/instructions.md`, Memory snapshot/tool guidance, note permissions) stays in this channel. Anything that varies with the mode pill or with workspace state rides the outgoing user turn instead: the `<coc-chat-mode>` directive carries the ask-mode read-only instructions (with the `notes/Plans` save destination nested inside them; `sentinel` chats get the read-only rules plus a fixed `<coc-sentinel-dispatcher>` block instead), the mode-specific `.github/coc/instructions-<mode>.md`, and an explicit transition note on the first turn after a switch out of ask (`packages/coc/src/server/executors/chat-mode-directive.ts`). Because it rides the user message, the directive is also prepended to the *stored* user turn, so the transcript renders what the model was told (the mode prose only — the repo's mode instructions are left out, and `promptPreview`/`fullPrompt`/title generation strip or skip the injected blocks). Resumed follow-ups pass the persisted transcript ID via `options.resume` while still sending the current turn's system prompt.

### Provider option contracts

Provider SDK option mappings are contracts, not internal adapter transforms. For prompt delivery, permissions, MCP wiring, resume/session IDs, model selection, and reasoning effort, confirm the installed SDK's accepted option surface and anchor coverage at the SDK boundary (delivered query options, initialized request/transcript shape, stream events, sanitized diagnostics). Wrapper-only argument assertions are insufficient: unsupported keys are ignored without a CoC-side error.

### Logging and diagnostics

Unsuccessful `result` messages warn-log through the SDK logger before returning failure; thrown SDK exceptions error-log before returning the same user-facing string. Diagnostics are allowlisted: result subtype/error flags, provider session ID, timing/turn metadata, terminal/API reason fields, exception name/message/safe stack/cause summary, requested/effective model, cwd, permission mode, MCP configured state and server names, latest in-call rate-limit status/type/utilization/reset/overage. Prompt and system-prompt text, credentials, image payloads, tool results, and transcript content are never logged.

### Token usage

Mapped from successful `result.usage`: `inputTokens`, `outputTokens`, `cacheReadTokens` from `cache_read_input_tokens`, `cacheWriteTokens` from `cache_creation_input_tokens`, `totalTokens`, native `actualUsdCost` from `total_cost_usd`, `duration`, `turnCount`. The `cost` field is reserved for provider-reported non-USD units such as Copilot premium request units and must not be displayed as USD. Forge's cost layer resolves displayed USD as `actualUsdCost ?? estimatedUsdCost` and records `displayedUsdCost` plus its source; its pricing lookup normalizes Claude CLI hyphenated/datetime/reasoning-suffixed IDs and Codex dated/suffixed IDs onto Copilot pricing-table entries before declaring pricing unavailable.

When the query handle exposes `getContextUsage()`, `TokenUsage` gains `tokenLimit` (from the effective `maxTokens`, never `rawMaxTokens`), `currentTokens`, and breakdown fields (`systemTokens`, `toolDefinitionsTokens`, `conversationTokens`) — even when Claude reports only a context snapshot and no per-turn totals. It is fetched once per turn at each settle point (`result` with no background work, `session_state_changed: idle`, or a released held terminal signal) **before** the streaming-input gate closes, while the subprocess can still answer control requests; fetching after the message loop races teardown. `CLAUDE_CONTEXT_USAGE_TIMEOUT_MS` (5s, `COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS` override) guards a hung request; failures warn-log and degrade to result-level totals.

### Quota

`getAccountQuota()` uses `acquireClaudeCredential` from coc-native on every
platform, then calls `https://api.anthropic.com/api/oauth/usage`. Native auth owns
credential parsing, source selection, expiry checks, refresh and persistence.
macOS storage runs `/usr/bin/security` for both reads and writes, keeping the
CLI's `apple-tool:` partition identity. Compact JSON writes use bounded secret
stdin; unsupported command sizes fail before launch. Reads honor the request
deadline; saves after rotation have a separate five-second bound. No host-native
Keychain update replaces the shared item's partition with the Electron code hash.
The host resolves `os.homedir()` and an optional `$CLAUDE_CREDENTIALS_FILE` to
absolute paths. All workspaces share the private `~/.coc/auth/claude/locks` lock
directory because credentials are user-wide; it contains no tokens or repo data.

One 30-second abort signal covers native acquisition, usage HTTP, response parsing
and the optional retry. A usage `401` permits one native `forceRefresh` acquisition
and one retry only if the access token changed. Native refresh locks and re-reads
the selected source before rotation. Refresh secrets stay in Rust; quota checks
create no SDK session. External Claude CLI writers remain outside SDK locks.
Cleanup/disposal aborts quota requests and prevents late quota publication.

OAuth usage maps `five_hour` and `seven_day` utilization into common snapshots.
Credential, network and parse failures yield no OAuth snapshots. The service then
uses the last `rate_limit_event`, followed by cached `accountInfo()` from a real
`sendMessage()` turn, or returns an empty result. OAuth usage takes priority over
both cached sources. The account-info fallback derives its key from subscription
or API provider and represents an active subscription below warning thresholds.

### Session persistence

Persistence uses the Claude Code transcript session ID. New `sendMessage()` calls pass a generated UUID as `options.sessionId` and persist any `session_id` emitted by the stream; follow-ups pass the stored ID as `options.resume`.

**Rewind anchor.** Each prompt goes to the CLI with a CoC-generated `uuid`, which Claude Code stores as that user message's transcript uuid. Once a `command_lifecycle` (or `user_message_uuid`) frame stamps the prompt as taken (the native Claude turn's prompt delivery), that uuid is the turn's `userMessageEventId` (the CLI echoes user messages only with `--replay-user-messages`, which CoC does not pass).

**Rewind and fork** (coc-native `ClaudeForkStore`, Rust `claude/fork_store.rs`) use Claude Code's own fork; CoC never writes transcripts. `rewindSession(id, anchor)` reads `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/*/<id>.jsonl`, walks the current chain (from the last main-thread message back through `parentUuid`), and plans a fork that keeps the history up to the message before the anchor; `forkSession(id)` keeps all of it. The fork is recorded as pending in `<data dir, default ~/.coc>/claude/forks/<newId>.json` and the new id is returned at once. The next `sendMessage` or `compactSession` on that id runs `--resume <source> --fork-session --resume-session-at <entry> --session-id <newId>`, so the CLI writes `<newId>.jsonl` (compaction passes the chat's folder as cwd, like turns, so the transcript lands in the chat's project folder); the record is dropped by the first run after that transcript exists (a run that fails first forks again next time). Rewinding a fork that never ran plans against its source, cut at the earlier fork point.

### Permissions

SDK `autopilot` → `permissionMode: 'bypassPermissions'` plus `allowDangerouslySkipPermissions: true`; SDK `plan` → `permissionMode: 'plan'`; all other modes (interactive/ask/undefined) → `permissionMode: 'acceptEdits'`. The CoC server normalizes chat `mode='plan'` to Ask before calling the SDK, so regular chat runs interactive/ask semantics and can create directories and write files in allowed working directories without prompting.

`acceptEdits` only auto-accepts file edits, so ask-mode turns append `ASK_MODE_AUTO_APPROVED_TOOLS` (`Bash`, `WebFetch`, `WebSearch`) to `allowedTools` as bare tool names (matching every use); otherwise those tools hit a permission prompt nothing can answer (headless, no `canUseTool`) and fail the turn. Autopilot skips the list — `bypassPermissions` covers it. The SDK's `system`/`permission_denied` frame warn-logs as `event: 'claude_tool_permission_denied'` with `toolName`, `toolUseId`, `permissionMode`, and decision reason (never `tool_input` or the rejection body); observational only, never failing the turn. The deliberate `AskUserQuestion` deny-rule denial logs at `debug`.

### Image attachments

Detection is content-based: `evaluateClaudeImageFile` sniffs magic numbers, so any readable PNG/JPEG/GIF/WebP is forwarded even with a wrong or missing extension (extension is a fallback only when bytes are unrecognized). With at least one qualifying image the initial streaming user message carries a block array of prompt text plus base64 image blocks; text-only turns use plain-string `content`. Recognizable but unsupported formats (HEIC/HEIF, AVIF, BMP, TIFF, ICO) are skipped with a sanitized `unsupported-format` diagnostic; SVGs, non-images, directories, missing files, and files over the shared conversion limit are ignored. Upstream, `attachment-utils.saveAttachmentsToTempFiles` normalizes each image temp file's extension to its decoded MIME type for extension-based consumers such as Codex.

### Additional directories

External directory policy widens filesystem scope beyond the per-request `workingDirectory`/`cwd`. Copilot passes every writable and protected external root (resolved against the working directory, de-duplicated) as the session config's `instructionDirectories` on both create and resume, so member repos' `AGENTS.md`/`.github/copilot-instructions.md` load even though the cwd is elsewhere (e.g. a repo group root). After Copilot creates or resumes the session, `RequestRunner` adds writable and protected external roots through `session.rpc.permissions.paths.add`; when `SendMessageOptions.readOnlyDirectories` is present, it also applies sandbox `readonlyPaths` through `session.rpc.options.update` before sending the prompt. Rejected or unsupported RPC updates fail the turn, and sandbox bypass requests are denied. Claude maps all external roots to the SDK's `additionalDirectories`, enables a required sandbox with `filesystem.denyWrite` for protected roots, preserves writes to the working directory, writable members, `~/.coc`, and the temp directory, and forbids unsandboxed commands. Codex rejects protected turns before session creation because its current adapter cannot express mixed access safely. Without protected roots, provider sandbox behavior is unchanged.

### AskUserQuestion suppression

When CoC's `ask_user` is present, `resolveClaudeDisallowedTools` (exported) adds the built-in `AskUserQuestion` to `options.disallowedTools`. It reads only `options.tools`, so CoC registering `ask_user` in every chat mode keeps the emitted array constant across a mid-chat mode switch. `ask_user` replaces it under a different name, so the SDK's `overridesBuiltInTool` flag (same-named built-ins only) cannot suppress it, and CoC wires none of the host callbacks (`onUserDialog`/`onElicitation`/`canUseTool`) it needs — an `AskUserQuestion` call would auto-fail before the user could answer.

### Tool-call capture

Assistant `tool_use` blocks are start events; user `tool_result` / `tool_use_result` payloads are terminal. Stored calls keep the original input in `args` and the actual output in `result`/`error` — never synthesized from input JSON. Built-in sub-agent starts (`Agent`/`Task`) normalize to CoC's `task` shape with `subagent_type` → `agent_type` and terminal metadata (`agentId`, `agentType`, status, output file, prompt/description) merged into `args`. Waits (`TaskOutput`) normalize to `read_agent` with `agent_id`, `wait`, timeout metadata. Assistant messages from inside a sub-agent preserve `parent_tool_use_id` as `parentToolCallId` for nested timeline rendering.

## Provider-Aware Model Resolution

`resolveModelForProvider(provider, requestedModel)` is the shared boundary helper for provider-bound chat flows. It keeps overrides only when valid for the selected provider (`gpt-*` for Codex, Claude IDs/family aliases for Claude, Copilot-compatible IDs for Copilot). Provider-default aliases (`default`, `provider-default`, `codex-default`, `claude-provider-default`) resolve to `undefined` = "let the provider choose". Invalid cross-provider overrides coerce to `undefined` and the server logs a warning before persisting turns or process metadata.

All `sendMessage()` implementations return `effectiveModel?: string` in `IInvocationResult` / `SDKInvocationResult`. CoC records it on assistant turns and reconciles `metadata.model` to it; omission means the provider default was used. This prevents dashboard records showing a selected model the provider did not run.

### Per-request model order

1. Explicit `task.config.model`
2. `PerRepoPreferences.defaultModels[mode]` (per-mode override)
3. `PerRepoPreferences.defaultModel` (repo-wide default)
4. CLI default (`undefined`). When the Copilot CLI's default is a model the account lacks, the request runner reruns the turn on `auto` and reports it as `effectiveModel`; an explicitly chosen model fails instead.

Automatic effort-tier choices use the destination provider's model catalog at enqueue
(or at execution for Auto provider routing). `available-effort-tier.ts` rejects missing,
disabled or effort-incompatible choices and tries that provider's built-in mapping for
the same tier. No compatible tier choice produces an actionable error. Catalog read
failures preserve the configured tier so execution can report provider errors. Enqueue
also defers missing-model validation when neither tier choice appears in the catalog;
execution-time deferred tier selection stays strict when the catalog read succeeds. Explicit
model selections stay authoritative; provider settings stay unchanged.

Variant models with a `capabilities.family` base are sent to the SDK as base model + resolved reasoning effort (`coc-native`'s Rust model selection).

### Reasoning capability and selection

`getSupportedReasoningEfforts` treats explicit `capabilities.supports.reasoningEffort: false` as an SDK opt-out, even when raw provider `reasoning_effort` lists levels. Otherwise raw levels precede `supportedReasoningEfforts`. Server execution, effort-tier validation and provider catalogs use coc-native's Rust capability. Dashboard catalogs use coc-shared's browser implementation and Rust-generated model types; boundary tests enforce parity. Auto omits effort for unsupported models; explicit unsupported first-turn preferences fail before dispatch. Follow-ups warn and omit unsupported per-turn overrides. Model-ID suffix inference cannot override an explicit opt-out.

### Claude reasoning effort

`ClaudeSDKService` forwards `SendMessageOptions.reasoningEffort` to the query's `effort` option (`normalizeClaudeEffort`). CoC's `ReasoningEffort` (`low`/`medium`/`high`/`xhigh`) is a subset of the SDK's `EffortLevel`, so recognized values pass through case-insensitively and the SDK silently downgrades unsupported levels. Unrecognized or absent values — including `max`, which CoC does not surface — omit `effort` so Claude's adaptive thinking decides.

### Claude model catalog discovery

Discovery spawns the Claude Code CLI in `stream-json` protocol mode, sends one `control_request` initialize message, and maps `response.response.models` into `IModelInfo`. The CLI advertises short alias ids (`default`, `opus`, `haiku`). `supportedEffortLevels` is filtered to CoC's vocabulary (`low`/`medium`/`high`/`xhigh`; `max` dropped) and surfaced as `IModelInfo.supportedReasoningEfforts`, driving the admin catalog REASONING column and effort-tier dropdowns; a model with no advertised levels (e.g. Haiku) omits the field. The CLI `description` maps to `IModelInfo.description` so `findClaudeCatalogModel` can family-match non-exact ids. The resolver prefers the native binary bundled beside `@anthropic-ai/claude-agent-sdk`, else `claude` on `PATH`, and passes `--setting-sources=` and `--tools ''` to skip user/project/local settings and tools. Malformed output, spawn errors, timeouts, or protocol changes fall back to the curated model list, whose Sonnet/Opus entries advertise conservative `supportedReasoningEfforts` so effort-tier validation resolves offline.

Executor-side validation (`chat-base-executor.getModelMetadataForReasoning`) resolves non-Copilot metadata exclusively from that provider's `listModels()` catalog (cached per provider), even when Copilot lists the same model ID. For Claude, `findClaudeCatalogModel` matches tier aliases, dashed/dotted IDs and provider-default turns against the CLI catalog. Claude effort uses query `effort`; Codex uses thread `modelReasoningEffort`; Copilot uses session `reasoningEffort`.

### Claude model ID normalization

Claude Code expects hyphenated IDs for version aliases (e.g. `claude-sonnet-4-6`). `ClaudeSDKService` normalizes CoC's dotted registry IDs (`claude-sonnet-4.6`, `claude-haiku-4.5`, `claude-opus-4.6`) before passing `options.model`. Non-Claude IDs and `claude-provider-default` are omitted so Claude Code uses its configured default.

## RequestRunner — sendMessage() Flow (Copilot)

```
1. isAvailable() → check SDK exists
2. createClient(cwd) → spawn fresh child process
3. Build ISessionOptions (model, streaming, tools, contextTier, MCP config, permissions)
4. Session creation or resume (falls back to create on resume failure)
5. session.setModel(model, { reasoningEffort, contextTier })
6. onSessionCreated callback fires
7. Attach AbortSignal listener for cancellation
8. sessionManager.track(session)
9. Route: streaming (timeoutMs>120s or onStreamingChunk) vs race-safe non-streaming send+idle wait
10. Empty-response handling (turnCount>0 = success). An intentionally silent turn (main agent's last `assistant.message` has no text and no tool calls) makes the Copilot runtime emit `session.error` `{errorType:'query', message:'No response was returned…'}`; `StreamingSession` settles that as an empty success instead of an error
11. FINALLY: remove abort listener, untrack + session.disconnect + client.stop
```

Step 9 avoids the SDK's `sendAndWait`, whose `session.error` handler can reject its internal promise before a catch is attached (unhandled rejection on slow hosts); `sendAndWait` is used only for sessions lacking `on`/`send`.

### Context tier

`SendMessageOptions.contextTier` (`"default" | "long_context"`) selects the Copilot context-window tier. It rides the session-options object on create and resume; in the delayed model-switch path (model + reasoningEffort both present) it moves to `session.setModel(model, { reasoningEffort, contextTier })`. Set it only for models whose catalog metadata advertises a long-context tier — `getCopilotContextTierForModel` (`model-context-tier.ts`) derives it strictly from `billing.tokenPrices.longContext.contextMax` (camelCase or snake_case), never from model names or `max_context_window_tokens`. Passing `long_context` without metadata support can leave the session on normal limits while reporting long-context.

## Idle Timeout (all providers)

`idle-watchdog.ts` implements `idleTimeoutMs` once for every provider: `reset()` is the first
statement of each service's stream loop, so **any** provider frame is activity. On expiry with
work in flight the watchdog reschedules instead of firing — suppression is tool calls in flight
for Copilot/Codex, plus pending background tasks for Claude (a draining session is
quiet on purpose). `0`/undefined disables it. On fire the turn aborts its `AbortController` and
settles as a **failure** with `Request idle-timed out after <ms>ms with no activity`; the
services keep an `idleTimedOut` flag so an idle kill is not reported as a user cancel.

Per provider: Copilot via `TurnEngine` (also arms the wall-clock cap); Codex arms both
idle and `timeoutMs`; Claude arms idle only (`timeoutMs` stays with the background-drain cap).

## Streaming Internals

Claude, Codex and ACP use `TurnText` to accumulate streamed text and separate
provider-detected message blocks. The adapters decide block boundaries and
when to emit the empty end-of-stream chunk.

`StreamingSession.run()` manages:
- **Dual timeout:** `timeoutMs` (wall clock) and `idleTimeoutMs` (inactivity) — first to fire kills the session
- **Completion detection:** `session.idle` → `turn_end` → 2s grace timer
- **Multi-turn MCP loops:** `turn_start` cancels the grace timer
- **Background tasks:** settlement deferred until `backgroundTasks` drains to zero
- **Shells that outlive the turn:** a detached/async `bash` shell does not hold `session.idle`, so the turn ends while it runs. After `sendWithStreaming` settles, `RequestRunner` reads the session's experimental `tasks.list` RPC once (`listRunningCopilotShells`, 2s cap, `[]` on a missing RPC or an error) and sends running shell tasks that carry a `pid` as one `onBackgroundTasksChanged` snapshot with `afterTurn: true`. Claude holds its turn open while background shells run and stops them with it, so it never sends `afterTurn`; Codex and ACP agents report no background shells, so a command they leave running is invisible to CoC.

State: `Idle → Streaming → Settled | Cancelled`, kept by the native turn (`turn.state`); the first settle or failure wins, so Copilot's doubled `abort` event is harmless.

### Thinking-only answer recovery

Claude and Copilot run these rules in Rust (`claude/turn.rs` and `copilot/turn.rs`, each with its own `AnswerFallback`). When a main-agent `suggest_follow_ups` call has no visible text since the previous tool call, it returns the latest non-empty readable thinking text, trimmed. Visible text suppresses recovery; every tool call clears the thinking and visible-text state. Callers normalize tool names. Other tools and opaque reasoning never produce recovered text.

Copilot feeds non-whitespace main-agent `content` and text deltas into `onText`, `reasoningText` into `onThinking`, and each `toolRequests[].name` into `onToolUse`. Events with top-level `agentId` or `data.parentToolCallId` do not affect recovery. Recovered text remains pending until settle, then joins the run's messages and streams; later visible text or another tool clears it. This avoids exposing thinking when Copilot emits its visible answer in a post-tool turn. Recovery resets the idle timer.

## Stream Error Guard

Installed once when the SDK module loads. Absorbs `ERR_STREAM_DESTROYED` via `uncaughtException` and `unhandledRejection` process listeners. `dispose()` removes the guard synchronously.

## MCP Configuration

```
~/.copilot/mcp-config.json               →  loadDefaultMcpConfig()
<workingDirectory>/.vscode/mcp.json      →  loadWorkspaceMcpConfig()
SendMessageOptions.mcpServers            →  explicit config
loadEffectiveMcpConfig: global < workspace < explicit; {} disables all MCP
loadDefaultMcpConfig: false              →  skips global/workspace files
forceReload: true                        →  bypasses the path-keyed config cache
```

Workspace MCP loading resolves from the per-request `workingDirectory`, not the process cwd, so concurrent repos do not share MCP state. VS Code workspace config uses a top-level `servers` map, normalized into `mcpServers` before reaching the SDK. Load results carry source-scoped `success`/`error` metadata so callers can continue with valid sources when another is malformed.

## CoC LLM Tools over MCP (provider parity)

CoC LLM tools are assembled in the coc package as `Tool<any>[]` (`buildChatToolBundle()` / `applyLlmToolPreferences()`) and passed to every provider via `SendMessageOptions.tools`. Every provider (Copilot, Codex, Claude, ACP agents) consumes the **same already-filtered array** through one provider-neutral MCP bridge, so `ask_user`, conversation search, work-item/bug creation, wakeups/crons, Tavily, comments, and memory tools work uniformly.

The tool contract (`Tool`, `ToolHandler`, `ToolInvocation`, `ToolResultObject`, `ZodSchema`) is owned by forge (`forge/src/ai/agent-contract.ts`, re-exported from `coc/src/agents/types.ts`, keeping runtime + bridge free of a compile-time dependency on `@github/copilot-sdk`. `defineTool()` is a local pure data-merge. No `Tool` is handed to the Copilot runtime directly (CoC tools reach it over MCP). `Tool.handler` is optional (declaration-only tools); `CocToolRuntime.callTool` returns an error result for a handler-less tool instead of throwing, while local `defineTool()` still requires one.

### Pipeline (`coc/src/agents/llm-tools/`)

1. `CocToolRuntime` wraps the per-invocation `Tool<any>[]`. `listTools()` returns JSON-schema descriptors; `listTools(true)` limits discovery to executable handlers. `executeTool(name, args, { signal?, toolCallId? })` invokes the original handler, preserves its complete raw result and propagates errors. `callTool()` uses that same boundary and normalizes results for MCP: leading text, inline binary images and visible failures. Invalid images and unsupported binary types return visible errors. Both call paths share invocation identity, request cancellation and `dispose()` cancellation. Upstream filtering controls the available tools. Installed extensions add their owner script policy through [extension tools](spa/canvas.md#extension-tools).
2. `CocToolBridgeServer` (`cocToolBridgeServer` singleton) registers each runtime under a random bearer token on a lazily-started `127.0.0.1` HTTP server (Rust, `coc-native/rust/core/src/mcp_bridge`; the runtime stays in JS and the server asks it through one host callback, `{op:'list'}` or `{op:'call',name,arguments}`) serving `POST /list` / `POST /call`. `/call` awaits `callTool` with no server-side timeout, so blocking tools (`ask_user`) keep the request open until the SPA answers. Reference-counted: torn down when the last runtime unregisters. It also serves `POST /mcp`, a stateless MCP **Streamable HTTP** endpoint (`registration.mcpUrl`, same bearer token): one JSON-RPC message per POST, JSON replies, `202` for notifications, `405` for GET/DELETE, `400` for batches. `tools/call` is answered as an SSE stream that writes a `: keep-alive` comment every 15 s (`MCP_HEARTBEAT_MS`) until the result event, so HTTP clients with body/idle timeouts stay connected while a blocking tool waits.
3. `bridge.ts` (`coc-llm-tools-mcp`) is a dependency-free hand-rolled MCP **stdio** server spawned as a child by the provider's MCP client, used only for ACP agents that do not advertise `mcpCapabilities.http`. It reads `COC_LLM_TOOLS_ENDPOINT` / `COC_LLM_TOOLS_TOKEN` from env and proxies `initialize`/`tools/list`/`tools/call` to the loopback endpoint.
4. `buildCocLlmToolsMcpConfig()` emits the `{ command, args, env }` stdio spec. The bridge path resolves to the dist-adjacent `bridge.js`, overridable via `setCocLlmToolsBridgePath()` / `COC_LLM_TOOLS_BRIDGE_PATH`; `command` defaults to `process.execPath`. When the host runs on an Electron binary (`process.versions.electron` set — the desktop server is forked as Electron's Node via `ELECTRON_RUN_AS_NODE=1`) and the launcher is that binary, the emitted `env` also carries `ELECTRON_RUN_AS_NODE=1`; without it the bridge child boots Electron's GUI runtime, never answers the stdio handshake, and the provider silently drops all CoC tools. It must be an explicit `env` entry because Codex sanitizes inherited env for MCP children; plain-Node hosts are unaffected.
5. `buildCocLlmToolsHttpMcpConfig(registration)` emits `{ url, headers: { Authorization: 'Bearer <token>' } }` for the `/mcp` endpoint. `COC_LLM_TOOLS_CALL_TIMEOUT_MS` (2^31-1 ms, the largest Node timer delay) is the per-call timeout for clients that take one; Claude Code otherwise stops an MCP call after 60 s.

### Provider wiring

Per request, only when `options.tools` is non-empty; disposed in `finally`.

- **Copilot:** `request-runner.ts` calls `registerCopilotCocTools()` (`copilot-coc-tools.ts`) and merges an `http` `coc_llm_tools` entry (`url`/`headers` from `buildCocLlmToolsHttpMcpConfig`, `tools: ['*']`, `timeout: COC_LLM_TOOLS_CALL_TIMEOUT_MS`) into `SessionConfig.mcpServers` beside caller/default servers, on create and resume; `SessionConfig.tools` is never set. A tool with `overridesBuiltInTool` (e.g. `ask_user`) adds `builtin:<name>` to `excludedTools`. Copilot matches bare `excludedTools` names only against model-facing names (`coc_llm_tools-<tool>` for bridged tools), so CoC tools named in the caller's `excludedTools` are dropped from the bundle before registration; no server is added when none remain. Copilot's `kind: 'mcp'` permission requests for the server are approved without the caller's handler (`isCocToolPermissionRequest`), as native tools ran unprompted; CoC's approval gate still applies inside the handler. `StreamingSession` and `captureCopilotToolInventory` map events/metadata tagged `mcpServerName: 'coc_llm_tools'` to the bare `mcpToolName` (`bareCocLlmToolName`), so `onToolEvent`, interceptors, the answer fallback and the inventory (source `coc`) see bare names. The registration is released after the session disconnects.
- **Codex:** a fresh `Codex` client is built with `config.mcp_servers.coc_llm_tools = { url, http_headers, tool_timeout_sec, enabled_tools }` (Streamable HTTP; Codex lists it to the model as the `mcp__coc_llm_tools` namespace), `enabled_tools` being the de-duplicated set of CoC tool names in the request. Bridged calls arrive as `mcp_tool_call` items reporting bare tool names. First-party calls store the actual tool input directly in `args` (e.g. `args.questions` for `ask_user`) to match the Copilot/Claude display contract; external MCP calls retain `{ server, arguments }`. Sub-agent spawns store `task` args with `agent_type: "codex"`, `agent_id`/`agent_ids`, prompt/model metadata and agent state; waits store `read_agent` args with `agent_id`, `wait: true`, and latest agent state.
- **Claude:** an `http` entry is injected into `query({ options: { mcpServers } })` under `coc_llm_tools` with `alwaysLoad: true` and `timeout: COC_LLM_TOOLS_CALL_TIMEOUT_MS`; caller `mcpServers` are forwarded normalized to Claude's shape. Each bridged tool is added to `options.allowedTools` as `mcp__coc_llm_tools__<tool>` so Claude Code never prompts for CoC's first-party tools. `tool_use` blocks with that name are de-namespaced to `<tool>` so `onToolEvent`, tool-call capture, and the timeline see the bare name.

## Logger Lifecycle

```ts
import { initSDKLogger, resetSDKLogger } from '@plusplusoneplusplus/coc/agents';
initSDKLogger(pinoInstance);   // once at startup
resetSDKLogger();              // in tests, restores the no-op logger
```

Without `initSDKLogger`, all internal SDK log statements are silently discarded.

## Warm-client registry (session prewarming)

`WarmClientRegistry` (`warm-client-registry.ts`) keeps a provider client process alive between turns, keyed by `makeWarmKey(provider, warmKey)`, for an idle TTL (`COC_WARM_CLIENT_TTL_MS`; `<= 0` disables warming). CoC passes the conversation process id as `warmKey`; `workingDirectory` is construction / per-turn execution context and is **not** part of the key. Status: `cold` (absent) → `warming` (factory in flight) → `warm` (parked, TTL ticking) → `active` (≥1 turn in flight). Copilot and Codex route warm-scoped `sendMessage`/`prewarm` through it (Codex's warm unit is a `CodexAppServerClient` and its process, with one tool-bridge route for its life, pointed at each turn's runtime); Claude never enters it. `keepWarm: true` without `warmKey` logs a warning and runs the turn cold.

**Pinned keys.** `pinWarm: true` on `sendMessage` (with `keepWarm`) or `prewarm` pins the key: its parked client gets no idle TTL and lives until an abort/error release, `evictWarm`, or `cleanup()`/`dispose()`. At most `COC_PINNED_WARM_MAX` (default 8, `0` disables) keys are pinned per provider service; pinning past the cap returns the least recently used pinned key to the normal idle TTL. CoC pins project orchestrator chats (`metadata.orchestrator`): the executors take `pinWarm` from `ChatTurnContext.orchestrator`, the prewarm route pins orchestrators, and the server evicts an orchestrator's warm clients on every provider when it is deleted or archived (`releaseOrchestratorWarmClients`). Pins are in-memory only, so after a server restart an orchestrator warms again on its next prewarm or turn.

**Claude live sessions.** Claude never enters the registry, but a pinned turn (`keepWarm` + `pinWarm` + `warmKey`) keeps its `query()` open after the turn's `result` instead of closing the streaming-input gate. The next pinned turn for the same `warmKey` pushes its user message into the same gate and reads frames until its own `result`, so the `claude` process is spawned once. A live turn settles only on `result` (a terminal `end_turn` frame or a trailing `session_state_changed: idle` does not end it), and the frame iterator is never `return()`ed between turns. The CoC tool bridge registration (URL + token) is owned by the live session; each turn swaps in its own `CocToolRuntime` with `registration.replace()`, and `canUseTool` delegates to the current turn's callback. A turn reopens the session with `resume` when the fixed `query()` settings differ (model, effort, permission mode, system prompt, MCP servers, tool names, directories, plugin dirs, dangerous-command guard) or its `sessionId` differs; errors, aborts, idle timeouts, background tasks, `evictWarm`, `rewindSession`, `compactSession`, `cleanup()`/`dispose()` and the cap (`COC_PINNED_WARM_MAX`, least recently used idle session closes first) close it. A reused process that ended between turns is detected (stream ends with nothing streamed) and the turn is retried once on a fresh session.

Status surfaces two ways, both off the same canonical `currentStatus(key)` calc:
- **Push:** `onStateChange` → `WarmStatusBroadcaster` → `ISDKService.onWarmStatusChange(listener)` (CoC's `WarmStatusBridge` subscribes and fans transitions onto process SSE streams).
- **Read:** `WarmClientRegistry.getStatus(key)` → `ISDKService.getWarmStatus(options)`. Copilot/Codex compute their `makeWarmKey(...)` and return `getStatus`; Claude omits the method. CoC's warm-only SSE stream calls this to send an initial `warm_status` frame on connect.

`prewarm({ warmKey, workingDirectory })` warms without creating a session (idempotent, no-op while active or warming-disabled, best-effort); a real send with the same `warmKey` mid-warm attaches to the in-flight warming. SDK sessions are still created/resumed/disconnected per turn via the `sdkSessionId` flow — no provider session objects are cached. `cleanup()`/`dispose()` evict every warm client.

## Cleanup

- `cleanup()` (async): aborts all sessions, removes the stream error guard, nulls `sdkModule`
- `dispose()`: sets `disposed = true`, removes the guard synchronously, fires `cleanup()` fire-and-forget
- `resetCopilotSDKService()`: disposes and nulls the singleton (test helper)

## Testing Notes

- **Shared `ISDKService` mock** in `packages/coc/src/agents/testing/` — vitest-free, exposed via the `@plusplusoneplusplus/coc/agents/testing` subpath. Factories: `createMockSDKService`, `createUnavailableMock`, `createStreamingMock`, `createFailingMock`, `createMockBridge`, `createExpiredSessionBridge`. Accepts an injectable mock-fn factory (`fn`); consumers pass `vi.fn` for spy assertions.
- `packages/coc/test/helpers/mock-sdk-service.ts` is a thin wrapper binding `vi.fn` and re-exporting the shared mock.
- Lower-level mock helpers in `packages/coc/test/agents/helpers/mock-sdk.ts` (`MockCopilotClient` — a different layer).
- Set `serviceAny.sdkModule` and `serviceAny.availabilityCache` to bypass the real SDK.
- Test provider SDK option mappings at the provider boundary: SDK module fakes, protocol fixtures, transcript/request assertions, stream-event assertions, or sanitized log assertions. Do not rely only on wrapper/adapter argument assertions for provider-owned option names.
- `sdk-runtime.test.ts` starts the pinned runtime over stdio with isolated persistence, verifies initialized tool metadata and a real tool callback, and resumes the session through a fresh client. `COC_COPILOT_MCP_AUTH_RUNTIME=1` exercises managed and generic OAuth ownership on that runtime; the development-only CLI supplies native vault inspection and targeted cleanup helpers.
