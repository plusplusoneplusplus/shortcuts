# Dashboard SPA — Canvas & source canvas

Two unrelated surfaces: the AI co-edited **canvas** (`features/canvas/`) and the
read-only **source canvas** (`features/chat/source-canvas/`). Chat list and lens:
[chat.md](chat.md); conversation rendering: [chat-conversation.md](chat-conversation.md).

The AI canvas has **no chat-side column**. It lives in the unified right panel as a
`coc://canvas/<canvasId>` page inside a web tab (`UnifiedCanvasTab`), or a
`coc://artifact/<canvasId>` page for artifact records (markdown, code, SVG, Excalidraw, HTML, image) in the
strip's own Artifacts block, in the standalone pop-out window, or as an inline
embed; the chat itself renders no rail, resize handle, or reserved width for it. An AI
`canvas-updated` event activates that tab and reveals the panel for non-Kusto kinds.
Kusto events carry `canvasType: 'kusto'`; events with `refreshOnly: true` and Kusto
events only refresh mounted views, preserving
the selected tab and panel visibility; result links and the `+` menu open them explicitly.
With no panel hosting the chat, every kind only refreshes mounted views. The panel
supplies `liveEvent` through its `useSyncExternalStore` relay. See
`features/repo-detail/unified-right-panel/AGENTS.md`.

Artifact cards: `scanTurnsForArtifacts` (`utils/conversationScan.ts`) reads successful
`write_artifact`/`save_artifact_file` results (bridged `mcp__coc_llm_tools__` and
`coc_llm_tools-` names included; results carry `artifactId`, `title`, `kind`, `revision`).
`ConversationTurnBubble` shows `TurnArtifactCards` (`shared/ArtifactCard.tsx`) under the
assistant turn that wrote them, skipping ids the turn text already embeds as
`artifact://<id>`; the chat header's `ChatArtifactsMenu` lists each artifact once. Both open
the `coc://artifact/<id>` tab through `canvasEmbedTabInput` only when the panel shows this
chat (`useUnifiedPanelHostForChat`); otherwise the cards are informational. No API call.

The initial and follow-up composers expose `/artifact` and `/canvas` while
`canvas.enabled` is on. Each is a skill-backed prompt directive: the composer
removes the token, selects the bundled skill of the same name, and sends the
remaining request through the normal provider-neutral selected-skill path.
`artifact` picks Markdown, code, Mermaid, SVG, Excalidraw or HTML and writes it with
`write_artifact` (files on disk, such as images, with `save_artifact_file`); `canvas` builds interactive extension canvases with
`extension_canvas` and redirects static requests to artifacts. Neither adds a
route, tool, or storage location. Comment and Ask AI prompts name a static record
as an artifact (`artifactId`, `write_artifact`) and a Kusto record as a canvas
(`kusto_query`).

Source files, notes, folders, and whisper diffs use the unified panel when it hosts
their chat. Mobile, embedded, pop-out, and background chats retain chat-owned source
or diff docks and session-only restore memory (`features/chat/openCanvasMemory.ts`).
Inline content remains in the transcript.

## CanvasPanel

`features/canvas/CanvasPanel.tsx` is a composition root for saved canvas records.
`canvas.enabled` gates ordinary canvas creation tools and composer affordances;
installed extensions use the independent `canvasExtensions.enabled` gate. The panel owns the public props, the
owner-routed `useCocClient` (explicit `routingRef` when supplied), fullscreen chrome, and layout, delegating
the rest:

| Layer | Holds |
|---|---|
| `features/canvas/hooks/` | `useCanvasRecord` (load, live `canvas-updated` reconciliation, `reloadNonce`, debounced revision-checked autosave, 409 conflicts), `useCanvasVersions`, `useCanvasComments`, `useCanvasSelection`, `useCanvasExport`, `useCreateKustoCanvas` |
| `canvas-panel-model.ts` | Pure helpers |
| `features/canvas/components/` | Header, banners, body renderer, selection toolbar, comments panel |

The routed client is passed into every kernel **explicitly** — that is what keeps remote and
clone workspaces hitting the workspace-owning server, and every canvas call in this file
(record load/save, versions, comments, export, run, extension reopen/reload, embeds, source previews) goes through it (see
[clone-routing.md](clone-routing.md)). The right panel's `+` menu discovers linked
canvases via `client.canvases.list(workspaceId, { processId })` and opens each as its own
tab; the tab strip is the canvas switcher, so the header's in-panel switcher only appears
for a host that passes `availableCanvases`. `ChatDetail` no longer lists canvases at all —
it only routes live `canvas-updated` SSE events (`useChatSSE`'s `onCanvasUpdated`) to the
panel.

Canvas tabs live in the strip's Canvas group, which shows at most three tabs
and lists the rest in its searchable +N overflow. This is presentation-only:
canvas ownership, active selection, clone routing, and the persisted tab set keep using the
normal unified-panel model.

### Editing and conflicts

Markdown canvases toggle between Preview (`chatMarkdownToHtml` with canvas embeds and
SVG fences enabled, hydrated by `MarkdownView` with `tableWrapToggle`) and Edit (plain
textarea). Tables share response [wrapping controls and styles](chat-conversation.md).
The viewer is keyed by workspace, routing ref and canvas id; content/history revisions
retain per-table wrap choices, while owner/document changes or remount reset them.
Wrapping is display-only and never triggers autosave.
Edits autosave debounced through `client.canvases.save(...)` carrying `expectedRevision`;
HTTP 409 surfaces a conflict, and a live AI update arriving over unsaved local edits is
held rather than clobbering the draft. The header revision chip steps through the canvas
versions API, showing older snapshots read-only and restoring one as a new revision
(blocked while local edits are unsaved).

`useCanvasRecord.saveNow()` cancels the pending debounce and writes through the same
`writeDraft` the timer uses — an explicit save is not a second write path. It returns
false on a 409, on any refused write, and when the draft moved while the write was in
flight (the write landed but the text on screen did not, so a close would still lose an
edit). `CanvasPanel` exposes it to a host through `onDirtyChange` / `onRegisterSave`,
the same two props `explorer/PreviewPane` and `NoteEditor` publish, so a host owning the
close affordance can prompt Save / Don't Save / Cancel.

### Window controls

`onFullscreenChange` re-renders the panel as a full-viewport overlay with the in-flow
column collapsed. `onPopOut` (supplied by the canvas tab through
`features/canvas/canvasPopOut.ts`) opens `PopOutCanvasShell`, routed from `entry.tsx` on
`#popout/canvas` with `?workspace=&canvasId=` at the canvas's OWNING workspace; the window
is named `coc-canvas-<id>`, so a repeat pop-out focuses it instead of duplicating, and a
blocked popup leaves the canvas in its tab. That window maps the global WebSocket
`canvas-updated` event into the panel's `liveEvent` and bumps `reloadNonce` on focus to
pick up AI tool edits that streamed over the chat SSE channel. Closing a canvas tab does
not unlink the canvas — it stays in the `+` menu and in transcript links.

### Selection, comments, and copy

Markdown Preview and Edit selections use `shared/SelectionActionsGroup`, the code
selection pill. `useCanvasSelection` owns native range/textarea tracking, clipped
positioning, focus retention and dismissal. Content, revision, mode and owner changes
revoke actions; history is read-only. Comments keep selected text as their anchor.
Attachment appends the selection with canvas id and revision through `onAttachToChat`;
non-Markdown Ask AI uses `onAskAi`. Neither sends a message.

Chat-directed actions reach the canvas's owning conversation through
`unified-right-panel/unifiedChatCanvasActions.ts`. `ChatDetail` publishes
`{ askAi, insertDraft, sendToAi }`; the tab resolves by `tab.chatId` and passes
`insertDraft` for Markdown attachment. Unmounted chats provide no attachment/send
actions. Pop-outs permit comments without chat delivery; inline document embeds remain
read-only source previews. Tab owner changes remount selection state. Comment reads and
writes discard late UI results after a server/workspace/canvas change; a batch is marked
`sent` only after its original owner's `sendFollowUp(message, 'enqueue')` succeeds.

`copyImageToClipboard` copies a preview image as an `image/png` bitmap;
`copySelectionWithInlineImages` (`utils/format.ts`) inlines images in a copied selection as
base64 `data:` URIs in the `text/html` clipboard flavor so they survive an external paste.
Markdown export can save to Notes, writing `canvases/<slug>.md` via `notes.saveContent`.

## Canvas types

### Code and SVG

`type: 'code'` canvases use `MonacoFileEditor` (shared with the repo explorer) in Edit
mode with the same debounced autosave.

`language: 'svg'`, or `xml`/unset content whose trimmed source starts with `<svg`, mounts
`SvgCanvasView` instead: rendered by default with a source view, downloading the raw
persisted source as `image/svg+xml`. It inserts only `sanitizeSvg` output into a
ShadowRoot; invalid SVG shows the sanitizer error and escaped source.

`shared/svg/sanitizeSvg.ts` is the client SVG trust boundary: it rejects malformed or
non-SVG XML, runs DOMPurify's SVG profile, strips scripts, event handlers, `foreignObject`,
script-bearing CSS/SMIL values, and external resource references, and preserves safe styles,
gradients, filters, and animation. Direct `href`/`xlink:href`/`src` values are limited to
base64 raster `data:` URIs; internal paint references like `fill="url(#gradient)"` stay
valid. **Any surface mounting the sanitized result must use a shadow root** so allowed SVG
`<style>` rules cannot reach the surrounding document.

### HTML and image artifacts

`type: 'html'` records render in `HtmlArtifactView`: an iframe with
`sandbox="allow-scripts"` (never `allow-same-origin`, so the page gets an opaque origin
with no CoC cookies, API or parent DOM) and `srcdoc` from `withArtifactCsp`, which puts a
CSP `<meta>` (`default-src 'none'`, inline scripts/styles, `data:`/`blob:` media) first
inside `<head>` so the page has no network. A Source tab shows the highlighted source;
Edit uses Monaco with language `html`. Inline embeds use the same sandboxed iframe.

`type: 'image'` records hold base64 content plus `mimeType` (PNG, JPEG, GIF, WebP) and
render in `ImageArtifactView` as a `data:` URL. They have no Edit mode, Copy content or
Export as HTML; Download file writes the decoded bytes with the image extension. HTML
also skips Export as HTML (Download file already gives the page).

### Copilot canvas extension discovery and runtime

`server/canvas-extensions/discovery.ts` reads `.github/extensions/*/` under registered
repository roots and `.copilot/extensions/*/` under `os.homedir()`, independent of
`COPILOT_HOME`. Like the Copilot CLI, the entry is the first of `extension.mjs`,
`extension.cjs` and `extension.js` present (`.js` follows Node's module-type rules). `canvasExtensions.enabled` gates all
discovery I/O. Groups resolve live members on every call; keys retain member
ownership as `<workspaceId>:<name>`, with `global:<name>` for user extensions.
Results carry the entry path, owning repository cwd (extension folder for globals),
optional package description and a SHA-256 hash of entry bytes and package metadata.
Discovery never imports code; malformed optional JSON is ignored, while unexpected
filesystem errors propagate.

This repository ships `.github/extensions/coc-log-tail`, a single-file extension that
tails `<dataDir>/logs/coc-service.ndjson` and `coc-desktop.log` (it finds `dataDir`
from `COPILOT_HOME`, not the cwd), serves a filterable SSE log view, and sends a
chosen line with nearby lines through `session.send`. The discovery content hash
covers only the entry file and `package.json`;
local imports require the explicit desktop Reload action to refresh running code.
`test/server/canvas-extensions/coc-log-tail.test.ts` runs it through the real host.
`.github/extensions/coc-chat-viewer` shows a transcript by process ID through the
tool-script bridge calling `get_conversation` (marked `readOnly` for this);
`coc-chat-viewer.test.ts` runs it through the real host and owner runtime.
`.github/extensions/mcp-server-list` uses only the Copilot SDK: `session.rpc.mcp.list()`
for servers and `session.rpc.tools.getCurrentMetadata()` for tools, grouped into
built-in and per-server MCP by `mcpServerName`; `mcp-server-list.test.ts` runs it under
a fake Copilot CLI parent and the real host.
`test/fixtures/canvas-extensions/built-app` is an npm-built sample: `build.mjs` bundles
TypeScript with esbuild into each entry format, with code-split chunks, a JSON import, an
ESM-only `node_modules` dependency and a web app (dynamic-import chunk, module Worker,
WASM, CSS) on a `localhost` URL. `built-extension.test.ts` runs every format through the
real host; `test/e2e/canvas-extension-built-app.spec.ts` loads the page in Chromium.

`extension-host.ts` provides the flag-gated stdio runtime. It starts
`process.execPath --import <resolver file URL> <entry>` with owning cwd,
conversation `SESSION_ID`, isolated `<dataDir>/canvas-ext/home` and Electron's
Node-mode environment when needed. The packaged `coc-sdk-resolver.mjs` resolves SDK
root/subpath imports and `require()` calls from CoC, overriding extension-local installations, and maps
`@coc/canvas-extension-tools` to the packaged CoC adapter.

The host uses `vscode-jsonrpc` and the installed SDK's protocol version. It captures
`session.resume` declarations, creates an absolute writable `workspacePath` under
`<dataDir>/repos/<workspaceId>/canvas-ext/session-state/`, and dispatches canvas
open/action/close requests. The encoded conversation directory is shared by its
extensions and persists across runtime restarts. Session workspace files remain
machine-local, excluded from snapshots and included in data wipe.
`session.send`, ephemeral queries and `session.mcp.list` use conversation-bound
callbacks; session IDs are checked before dispatch. `canvas-extensions/mcp-server-list.ts`
answers `session.mcp.list` from `resolveWorkspaceMcp` for the owner workspace (group
member union included), with `global` as `user` and workspace/member as `workspace`.
Enabled servers start as `pending`; disabled servers remain `disabled`. Tool
discovery records `connected` or `failed` per extension runtime. Failed discovery is
logged and exposed with a safe error on the server row; other servers remain usable.
No config, env, headers or Copilot `host` field is returned.

### Session events and sendAndWait

While an extension runtime is alive, `session-events.ts` (`SessionEventBridge`) follows the
owning conversation's process output and sends Copilot `session.event` notifications in the
CLI's order and envelope (`id`, `timestamp`, `parentId` chaining persisted events,
`ephemeral`): `message-queued` becomes `user.message`; chunks become ephemeral
`assistant.message_delta`; the first top-level tool start of a model call emits
`assistant.message` with `toolRequests`, then `tool.execution_start`/`complete`; model
output after settled tools starts a new `assistant.turn_start`; per-turn usage becomes
ephemeral `assistant.usage`; `complete` emits the final `assistant.message`,
`assistant.turn_end`, `session.error` for failed turns, then ephemeral `assistant.idle`
and `session.idle` (`aborted` for cancelled turns). The bridge re-subscribes after each
`complete`, because the process event bus releases a channel when a turn completes.
`session.sendAndWait` registers a waiter before the enqueue-only send and resolves at the
first settled turn that has an assistant turn after the delivered user turn (buffered
messages match by stored content), returning `{ response, aborted?, completionEventId }`.
`responseSchema` is not enforced. Only the first of parallel tool starts is listed in
`toolRequests`.

### joinSession tools, commands and hooks

The host records the `tools` (with handlers), `commands` and `hooks` flag an extension sends in
`session.resume`. When canvas extensions are on, building a turn context that includes the
fixed canvas extension tools starts the conversation's extensions, as the CLI starts them
with a session (`registry.sessionRegistrations`, waiting at most 15 s per extension; slower
ones keep starting and join a later turn). `llm-tools/extension-session-tools.ts` turns their
tools into that turn's LLM tools for every provider; a name another tool already uses is
skipped and logged, never overridden. Calls follow the CLI protocol: the host publishes
`external_tool.requested`, the extension answers `session.tools.handlePendingToolCall`, then
`external_tool.completed`; turn cancellation aborts the call and the deadline is five minutes.
Tool and command calls run outside the per-extension operation queue (`useHost`) while
holding the runtime against idle expiry.

A composer message that is exactly `/name args`, claimed by no meta-command or skill, goes to
`POST /api/workspaces/:ws/canvas-extensions/commands/run`; the owning extension runs it
(`command.execute` → `session.commands.handlePendingCommand` → `command.completed`) and the
text never reaches the model. `{ handled: false }` (or a 404 from an older server) sends it
as a normal message. Hooks are observational: the event bridge invokes `hooks.invoke` for
`sessionStart` (after resume), `userPromptSubmitted`, `preToolUse`, `postToolUse`/
`postToolUseFailure` and `agentStop`, but hook outputs cannot change CoC's prompt or tool
decisions.

`session-rpc.ts` (`SESSION_RPC_METHODS`) answers the read-only `session.*` methods public
extensions call, from the conversation record and the registry: `model.getCurrent`/`list`
(the conversation's model only), `metadata.snapshot`/`isProcessing`, `usage.getMetrics`
(cumulative tokens; costs 0), `canvas.list`/`listOpen` (running runtimes of the owner only:
listing never starts an extension), `extensions.list` (installed and generated, `running` or
`dormant`), `mcp.listConfigured`, `mode.get` (`plan`, `autopilot`/`sentinel` → `autopilot`,
otherwise `interactive`), `name.get`, `workspaces.getWorkspace`, and empty `skills.list`,
`agent.list`, `agent.getCurrent` and `plan.read`. Results validate against the SDK's
`api.schema.json`.

`test/server/canvas-extensions/copilot-conformance.test.ts` compares CoC with a recording
of the conformance probe (`test/fixtures/canvas-extensions/conformance-probe/`) under the
pinned Copilot CLI (`copilot-cli-conformance.json`, re-recorded with
`COC_CANVAS_COPILOT_RUNTIME=1 COC_COPILOT_CONFORMANCE_RECORD=1`), runs CoC's side through the
production registry, validates events and RPC results against the SDK schemas, and keeps an explicit, shrinking
`EXPECTED_GAPS` list.

### Extension tools

`tools.ts` exposes `getCanvasTools` and `executeCanvasTool` through standard `session.tools.getCurrentMetadata`,
`initializeAndValidate` and `execute` without extension-side CoC imports or declarations.
The unattended owner runtime supplies current executable, registered, scriptable,
read-only CoC handlers and schemas before any provider turn. Declaration-only provider
tools and captured conversation inventory do not authorize execution. Live MCP
discovery adds names, `mcpServerName`, `mcpToolName` and `input_schema`. Each extension
host retains only its last validated descriptor catalog; explicit metadata requests
refresh it, and execution discovers it lazily if absent. Execution uses that name
mapping, checks current configured enablement, and connects only to the target
server, whose live metadata and policy are rechecked by the owner runtime.
Ambiguous names fail; extension-supplied names never select a transport or grant access.

Discovery and execution use direct owner tool operations through the queue's
`runOwnerScript` seam and `withOwnerToolRuntime`, without generated scripts or inference.
`CocToolRuntime.executeTool` retains raw handler results; complete SDK success/failure
envelopes pass through unchanged, structured CoC values retain their full payload,
and thrown errors remain failures. The shared owner service enforces deadlines and
the complete-envelope byte limit. Workspace server/tool policies, exclusions,
scripting flags and approval checks remain intact.

HTTP/SSE operations use
fresh SDK clients and sessions through internal `sdk-mcp-client.ts`, preserving native
account authentication and complete SDK result fields. Permission callbacks resolve
model-facing tool names through exact-server SDK metadata before checking raw tool
policy, and return `approve-once` or `reject` decisions. Stdio uses the scoped MCP client.

Missing native authentication fails explicitly without initiating login,
importing credentials or changing accounts. Managed Teams requests use the existing
host credential handler. Discovery has a 30-second budget and at most four concurrent
server connections; MCP execution has five minutes, with a 16 MiB complete-result
ceiling. Clients belong to one request and
close on completion/cancellation. Instance close, owner removal/archive,
disablement and disposal cancel outstanding calls; late results cannot cross owners.
The optional CoC script adapter retains its independent read-only declarations.
Session logs and stderr carry the extension key. Unsupported methods return
MethodNotFound and log once per extension/method.
Startup and ordinary RPC deadlines default to 60 seconds; actions allow six minutes
for extension-owned waits and tool execution. Timeouts and transport failures
terminate the child; idempotent disposal waits for exit with forced termination
after two seconds.

The CoC-owned `coc.toolScripts.v1` RPC uses `register { sessionId, tools }`,
`run { sessionId, requestId, code, state? }` and `cancel { sessionId, requestId }`.
Extensions call `createToolScriptBridge(session, { tools })` from
`@coc/canvas-extension-tools`, then `runScript(code, { state?, signal? })`.
This adapter uses the SDK connection without changing its API or pin. The host
accepts one declaration of up to 16 registered, scriptable, read-only tools;
extra payload fields cannot supply ownership or tool grants.

The registry binds workspace/conversation/extension, rechecks owner and live extension
availability, and invokes `canvas/owner-tool-script-service.ts` through the queue's
owner runner. Tools intersect owner permissions; nested scripts and the optional MCP
pair are excluded. Scripts call handlers without provider turns or transcript writes,
independently of optional canvas host/script flags. Each run has a 30s budget and a
16 MiB ceiling covering result, logs and envelope; failures return whole JSON outcomes.
The host accepts four pending runs and 256 KiB of source per run. Request cancellation,
instance close, owner removal/archive, disablement and host disposal abort pending work.
Close cancels before waiting on the action queue; other owners retain their work.

`host-registry.ts` owns lazy runtimes by workspace/conversation/extension key.
Calls serialize per runtime; crash recovery reopens all known instances with their
saved input before dispatching the next action, without replaying failed actions.
Open instances prevent idle expiry; otherwise `COC_CANVAS_EXT_IDLE_TTL_MS` defaults
to 600000. The server forwards archive/removal events and reconciles filtered clears
against surviving owners, including persisted workspaces without running hosts.
Disabling the flag and shutdown stop runtimes and drain pending startup; deletion
removes only the conversation owner's session workspace.
`conversation-callbacks.ts` binds `session.send` to owner-validated
`ProcessMessageDeliveryService.deliverOnce`: attributed text, stable message receipt,
enqueue-only delivery and ordinary pending-message/SSE handling. Busy conversations
buffer until the next turn boundary. Ephemeral queries reuse `createExtensionCompleteFn` in `canvas-extensions/completion.ts`
with the active conversation provider, recorded model and follow-up model policy.
The one-shot invoker denies permissions and ambient MCP, adds no turn, and rechecks
owner/flag state before returning.

The registry caches cloned SDK declarations in memory by entry path/content hash
after successful startup. Capability lists check the live flag and conversation
owner before using a cached entry, without creating or hydrating a runtime.
Discovery supplies the current hash on each tool call; a changed path/hash refreshes
an existing runtime and reopens known instances before dispatch. Idle expiry preserves
declarations; disable/shutdown clear them. Opens and actions retain separate
conversation processes even when their declarations come from the shared cache.
Hash refresh does not replace mounted guests. Explicit tool or desktop Reload retires only
that workspace/conversation/extension runtime and invalidates its declarations,
regardless of hash. Retirement cancels scripts and revokes queued/late runtime work;
the next open hydrates saved instances and reads all code in a fresh process.
Other conversations and workspaces keep their runtimes. Every saved open instance
of the same extension in the exact conversation receives one `runtimeReload` marker
`{ id, error? }` and revision-checked update. Closed siblings stay closed. Success
publishes after all runtime opens succeed; runtime failure stops the replacement
and publishes an error marker to affected views. Persistence conflicts fail without
overwriting concurrent input or retrying. Multi-record saves can fail partway;
callers receive the persistence error and can explicitly reload again.

Server composition supplies shared runtime, CanvasStore hydration and update notifier
services through `getCanvasExtensionRuntime`. Standard chat, follow-up, Ralph and
owner-script turns bind their exact workspace/conversation in the common tool builder.
The async turn context adds one short discovery-only system catalog line per extension
when any extension tool survives preference filtering. The live flag is independent of
`canvas.enabled`; disabled, browser-only, Coda and native PR review turns omit both
extension tools and catalog. Tool assembly and catalog discovery never start children.

`llm-tools/canvas-extension-tools.ts` provides three provider-neutral factories with a
live gate before discovery, owner reads or runtime calls. `manage_canvas` takes a
required `action`: `open` needs a qualified `canvasId` (optional `instanceId` reopens a
saved instance, optional `input`); `close` needs `instanceId`, rejects `canvasId`/`input`
and keeps the saved record. `reload` requires an open `instanceId`, rejects
`canvasId`/`input`, forces a new runtime even for unchanged entry hashes, and returns
`refreshedCanvasIds` for all open instances of that extension in the conversation.
It preserves their saved IDs/input and session files; runtime memory and unsaved
page input can be lost. Running owner operations finish first; actions are never
replayed. Tool cancellation revokes queued work and late success/error publication.
Cancellation after retirement keeps the old process stopped; stale views require an
explicit reload rather than automatic replay. Open reuse follows [Instance reuse](#instance-reuse). Invalid actions fail after the live gate. Open persists a
`copilot-extension` record in the conversation workspace, with extension key, declared
canvas ID, instance ID, input and title as JSON content. Runtime URLs stay in memory.
The shared notifier emits both WebSocket and process updates on open/close/reload. A closed
marker retains reopen input while excluding that record from runtime hydration.

`instance-records.ts` reads owner-filtered records and supplies the registry's optional
`loadInstances` callback. First use restores every saved open instance before the next
operation. Group records belong to the group conversation; runtime descriptors retain
member cwd. `instance-service.ts` shares opening, persistence and per-conversation
serialization across tool factories and tab reopening, preventing duplicate records and
close/open races. `GET /api/workspaces/:id/canvas-extensions` lists discovered
extensions (key, name, description) from discovery alone, never starting a child, and
returns an empty list while the flag is off. `POST /api/workspaces/:id/canvas-extensions/open`
with `{ processId, extensionKey }` opens the extension's first declared canvas in that
conversation, always reusing its saved instance regardless of the singleton flag; it
shares the owner queue and failure envelopes below. The panel's `+` menu uses both through `canvases.listCopilotExtensions`
and `canvases.openCopilotExtensionByKey`.
`POST /api/workspaces/:id/canvases/:canvasId/copilot-extension/open`
derives the conversation and extension identity/input from the saved record, revalidates
the live owner/gate, re-sends `canvas.open` and returns an uncached runtime URL plus
extension key. Closed records reopen with their original input. Request bodies cannot
override ownership or input. The matching `POST .../copilot-extension/reload` route
shares tool reload and refreshes all saved open instances of the selected extension,
including a closed target explicitly reopened by the desktop. Both operations
share the owner queue with tools and wait for running owner operations to finish.
Disconnects revoke queued requests and prevent late persistence without disposing
a runtime shared with another view. Reload
preserves saved input and the session workspace, while runtime memory and unsaved
page input can be lost. Failures return structured errors and runtime failures update
existing records with error markers; retrying Reload after code repair starts a
fresh child. Reload and ordinary desktop reopen notifications carry `refreshOnly`
on both channels, preserving tab selection and panel visibility.
Failures use SDK `resultType: 'failure'` envelopes whose
`textResultForLlm` contains `{ success: false, error: { code, message } }` JSON,
preserving CanvasError details and MCP `isError` across providers. Failed initial persistence closes the newly opened runtime instance.

`coc-desktop/src/extension-canvas-host.ts` provides dedicated Electron guests through
the shared webview guard, separate from the browser manager's history/control registry.
It accepts credential-free HTTP loopback sources (`localhost`, `127.0.0.0/8`, `[::1]`). A `file://`
canvas URL never reaches it: `CanvasExtensionHost.open` maps a file inside the extension's own folder
(realpath-contained) to a private per-host loopback server (`file-canvas-server.ts`: GET/HEAD only,
no-store, contained realpaths, closed on dispose) and refuses any other file. The guest uses in-memory sessions keyed
by extension identity and binds exact-origin navigation/request gates before loading.
Cross-origin loopback navigation emits one `reopen` state without loading the target
or opening the system browser. The SPA retires that guest and reopens the saved identity
through main's existing server endpoint, attaching a fresh guest to the server-confirmed
source. One automatic handoff per mount is allowed; unchanged origins and failures show
Retry. Guest targets never expand the exact-origin gate.
External HTTP(S) links use the system browser and popup windows are denied. As in the
Copilot app, live guests get clipboard writes, fullscreen and pointer lock
(`isExtensionCanvasPermissionGranted`); every other permission, and every permission for
non-guest contents, is denied. Guest downloads open a save dialog; others are cancelled. Owner reload/destruction, attachment expiry and host disposal revoke guests.

Guest Ctrl+F/Cmd+F routes in main to the owning window's `find-bar-host.ts` bar,
which searches the active WebContents with Chromium `findInPage`. Guests receive
no preload bridge; SPA shortcuts retain `defaultPrevented` ownership. Focus changes,
guest navigation/crash and closure retire searches, and results match target/request.

`extension-canvas-ipc.ts` owns one host for the desktop lifetime. Its preload
`extensionCanvas` bridge accepts saved workspace/canvas IDs, not runtime URLs.
Its optional boolean reload argument selects the reload POST. The installed guest
shows a Reload control with confirmation of the shared runtime and input loss;
loading disables it, errors keep it available for recovery. Each attempt replaces
the guest with a fresh view identity and discards late old-view replies.
`CanvasBodyRenderer` passes the saved reload marker to `CopilotExtensionCanvasView`.
A changed success marker replaces the guest through ordinary open; an error marker
closes it and shows the error without opening. Ordinary opens preserve the marker,
so their own revision notifications cannot trigger a reopen loop. Repeated channel
delivery keeps the same marker. Owner changes revoke old views and pending replies.
Main reopens through the POST on the desktop's fixed local server and
derives the URL/key from that response. IPC requires the registered SPA main
frame on that server; close, reload, crash and shutdown abort pending opens.
Late and superseded responses cannot create or retire another view's guest.

`CopilotExtensionCanvasView` renders `copilot-extension` records without interpreting
their descriptor JSON as document content. Only `UnifiedCanvasTab` opts into guests;
clone routing and workspace-owner context restrict them to local desktop owners.
Browser, remote, inline and pop-out surfaces show a desktop-only message without
opening a runtime. Each mount/effect gets a unique attachment identity; record updates
retain the guest without reopening. The header keeps title, extension badge, fullscreen
and close, while descriptor editing, export, history and comments stay unavailable.

The typed client exposes `canvases.openCopilotExtension` for saved-record reopening.
Native Copilot loading/rendering remain opted out on create/resume/fallback; the pinned
runtime's opt-in controls and one-process/tool-set conformance are covered by
`copilot-native-loader.test.ts`. See [SDK ownership](../sdk-wrapper.md#canvas-extension-ownership).

### Instance reuse

The SDK and host support many instances per canvas, keyed by `instanceId`. With
`canvasExtensions.singletonPerSession` on (default, live, server-only), `openInstance`
keeps one instance per qualified canvas ID per owner conversation. An open with no ID,
or an unknown ID, resolves to the saved instance: open first, else closed, most
recently updated first. Results carry `reused`. Supplied `input` replaces the saved
input and is sent to the extension's `open`; omitted input keeps the saved one.

Reuse runs inside the per-conversation owner queue, so concurrent opens produce one
record. Other extensions, canvases and conversations stay separate. Pre-existing
duplicates are never merged or deleted: each stays hydrated while open and reopenable
by its own ID. With the flag off, an open without a known ID creates a new instance.

### Generated conversation extensions

`generated-packages.ts` stores managed source under
`repos/<workspaceId>/canvas-ext/generated/<encoded-process>/<generated-id>/`.
Each publication names one bounded revision directory containing `extension.mjs`
and explicit assets. The content hash covers every file. `generated-publication.ts`
serializes publication/replacement/deletion with instance operations, checks owner
leases after awaits and journals durable writes for startup recovery. Recovery
starts no application code. Failed replacement retains committed source for an
explicit reload and never replays actions.

`resolveOwnerCanvasExtensions` merges installed discoveries with only the exact
conversation's publications. Installed REST discovery and system catalogs remain
workspace-wide. Generated identity and declaration paths include the full owner.
Execution cwd must match the conversation's validated registered/member root.
Source reads use authorized workspace/member and trusted staging roots plus
realpath containment. Managed deletion rejects symlinks and retries failures.

The existing host and `copilot-extension` desktop guest render generated records.
Their writable workspace is `session-state/<encoded-process>/generated/<id>`.
Close/archive/restart preserve source and application files. Permanent generated
artifact deletion and owner deletion remove records, source and application state.
Persisted owner enumeration covers both source and state roots; startup reconciles
orphans and interrupted revisions. Snapshots exclude machine-local packages and
report omitted runtime record counts; wipe includes both roots.

`extension_canvas` runs Node with filesystem/network access under the live extension
flag and normal tool permission policy. It accepts a self-contained staged entry
and explicit assets; dependency installation and artifact compilation are outside
its contract. Interactive records have no generic offline HTML export. Raw
unsupported descriptors are retired under the canvas lock before listing.

### Kusto canvases

`type: 'kusto'` renders `features/canvas/KustoView.tsx` (`KustoChart.tsx` for native SVG
charts), gated by `kusto.enabled` (`isKustoEnabled()` in `utils/config.ts`, default off).
Layout, top to bottom: one connection bar (cluster + database, `kusto-connection`, or
portaled into an embed header slot), a query editor card whose footer holds Run, the run
status pill, and the Ask AI toggle, then a Results card whose header carries the row/column
summary, the Table/Chart segmented switch, and CSV download. Chart controls are one toolbar:
icon buttons for the chart type (`kusto-chart-type-<type>`), an X select, numeric Y
columns as toggle chips (`aria-pressed`, swatch matches the plotted series), and a
Split-by select. The panel passes its explicit `routingRef` into `KustoView`;
Run, chart saves and Ask AI resolve through that owner route (`null` means page
origin), while request payloads retain raw workspace IDs. Inline views without
an explicit route use workspace ownership. Run executes server-side via `client.canvases.run(...)` with no AI turn;
Shift/Ctrl/Cmd+Enter in the editor also runs (`isRunShortcut`). When linked to a chat (and
not compact or read-only), the Ask AI toggle opens a one-line prompt that sends a follow-up
naming `kusto_query`.

`runKustoCanvas` accepts a required query executor, passing it the resolved inputs
and exact persisted canvas snapshot, including workspace and optional conversation.
It owns persistence, not SDK construction or execution transport. Built-in Run uses
`runOwnerToolScript` with the queue's owner runner, narrowed to `execute_kusto_query`
and without MCP or extension identity. The fixed script passes resolved inputs as
state, validates the complete tool result and honors owner preferences/approval.
This internal path needs no optional canvas host/script flags. The route remains
`client.canvases.run`'s UI transport and has no SDK factory or execution fallback;
`kusto_query` supplies its shared executor directly as a canvas-producing convenience.
Run requires the stored conversation to be a live, unarchived chat in the exact
workspace. Its pre-persistence guard rechecks that owner, live Kusto enablement and
request cancellation before writing either success or error. `CanvasMutationService`
tracks request-owned controllers; the server lifecycle fanout aborts the exact owner's
pending runs on removal/archive and revalidates survivors on workspace-filtered clears.
Live Kusto disablement and server shutdown abort pending runs; disposal blocks new runs
and unsubscribes configuration notifications. HTTP disconnects abort only that request.
Completed runs release their tracking and listeners. Cancelled work cannot persist late
successes or errors, even if the SDK ignores abort or the owner is restored; shared
credentials and other owners remain intact. A timeout stores one error and never reruns. Success and
query-error states use `CanvasStore`'s atomic revision check against that snapshot.
Concurrent edits or another completed run cause a conflict without saving or notifying. The Run route
returns HTTP 409 with `revision-conflict`, `currentRevision` and the current canvas;
`kusto_query` returns a tool failure asking for a reload. Neither path retries execution.

Results use `shared/InteractiveTable`, shared with markdown tables. Unwrapped tables
with more than twelve visible columns grow past the pane to retain readable
content-proportional widths; the table's own scroll container handles overflow.
Hidden columns are excluded from width normalization. Header and numeric-summary
overflow is clipped, with full text in tooltips. Resizing uses measured pixel widths.
Kusto supplies the shared Wrap text control with in-memory state per mounted view.
Wrapping survives result revisions and Table/Chart switches, resets on workspace or
canvas changes, and defaults off on remount. Native table rows grow with wrapped
content without virtual row measurements. Display settings do not mutate query
results or canvas revisions.

Authentication belongs to the owning server's `kusto-client-runtime.ts`, shared by
Run and tools through `getKustoRuntime`. Authentication always
uses native `MicrosoftTokenProvider` with Azure CLI/auto refresh. Host file settings
`kusto.azureCli.account`, `tenant`, and `subscription` optionally pin the exact CLI
`user.name` and tenant/subscription UUIDs. Empty settings select native active-account
mode; partial settings fail. Rust resolves and pins active identity on first token
use, checks it before cached returns, and rejects changes with `AccountMismatch`.
A new provider lifecycle is required to select another identity. File edits require
host refresh or the next manual start. The SDK resolves
cloud/MFA audiences into the credential's scopes. Host adapters invalidate on host
identity/flag changes and close on shutdown. Native auth owns token validation,
expiry, caching and renewal; the adapter maps access token/expiry to the SDK
credential shape and passes redacted `AuthError` through the SDK error envelope.
Unknown auth payloads are sanitized without fallback or replay.
Real standalone execution requires a host client factory;
unwired callers fail rather than constructing an alternative credential.

Each query or command owns an SDK client because SDK cancellation is client-wide. Request
abort closes that client and its connection pools, rejects late results and leaves
shared credentials and concurrent requests intact. Closing the host adapter aborts
all its requests. Both standalone tools forward their invocation signals through the
executor and runtime. Cancellation during shared client construction stops waiting
without disposing shared state.

`kusto-exec.ts` rejects direct management commands on the query path before client
construction. The query contract exposes `executeQuery`, targeting `/v2/rest/query`
with `request_readonly: true`; query text cannot override that service request
option. The separate command factory exposes `executeMgmt` through `/v1/rest/mgmt`,
sharing host credentials and ownership checks. Tool approval policy lives in
[LLM Tools](../llm-tools.md#kusto-tools). Both result paths are JSON-safe and capped
at 10,000 rows and 8 MiB of serialized UTF-8 JSON, including column metadata. Lower per-call limits are
validated before execution. Results retain a row prefix and count every returned
row without converting discarded cells; oversized column metadata fails explicitly.

`CanvasPanel`'s header offers a new-Kusto action (`data-testid="canvas-panel-new-kusto"`)
creating a blank `type: 'kusto'` canvas, best-effort seeding cluster/database from the
workspace's most recent Kusto canvas (`kustoCreate.ts`). The button renders only when the
flag is on **and** the open canvas is itself Kusto (`kustoEnabled && kind.isKusto`), so it is
reachable only from an existing Kusto canvas. Kusto canvases own their editing
surface: no markdown Preview/Edit toggle, no HTML export. Older revisions route the stored
snapshot through the same `KustoView` in `readOnly` mode so historical rows render via
`InteractiveTable`. Kusto canvases never feed serialized row JSON to `chatMarkdownToHtml`,
which would cost a parse of up to `MAX_KUSTO_ROWS` (10,000) rows per revision switch.

### Inline embeds

Bare `canvas://<canvasId>` and `[label](canvas://<canvasId>)` references (or the same with
`artifact://`, which `write_artifact` returns for Excalidraw) in chat and
Markdown canvas previews render through `shared/CanvasEmbed.tsx`. IDs contain 1–128
letters, digits or hyphens and start with a letter or digit. Inline/fenced code
and Edit text stay literal. The owning workspace routes descriptor reads and
interactive calls. Persisted `type` selects Excalidraw, desktop-only extension affordances, compact
`KustoView`, or a plain markdown/code document preview. Document previews do not expand
nested references, bounding self/cyclic links. Preview displays saved Kusto results
without running queries. Historical `.md-excalidraw-embed` placeholders remain supported.

All generic embeds share a title/type disclosure. Sentinel conversations default every
kind to collapsed, including Kusto's last group member and historical Excalidraw
placeholders. `ChatDetail` passes its resolved conversation mode through
`ConversationArea`, both pinned and normal bubbles, and `ChatRenderContext`;
embed defaults never infer mode from titles or individual turns. Ordinary chats keep
expanded generic embeds and the Kusto group default. Dedicated panels keep their own state.

Collapsed bodies and Kusto connection portals stay mounted, hidden and inert,
preserving view state and drafts without layout space. Manual choices override
defaults per occurrence. `MarkdownView` retains choices across HTML-driven portal
remounts, scoped by resolved server/workspace owner, chat, canvas and occurrence; changing ownership
resets that memory. Loading and errors use the same disclosure and rendering gate.

With the unified right panel enabled for the embed's own chat, a loaded embed
retains a separate **Open in panel** action in its header, including while collapsed.
The chat id reaches the embed through `ChatRenderContext.chatId` —
`CanvasEmbed` is mounted by `MarkdownView` through a `createPortal` from a placeholder
in pre-rendered HTML, and React context crosses portals where props cannot. The tab
descriptor is built by the `+` menu's own builder, so the embed, the menu, and an AI
update all reach one tab id for one canvas. Without a matching host, the action is
omitted and the inline disclosure remains available.

`KustoEmbedGroupProvider` (`shared/KustoEmbedGroup.tsx`, wrapping the turn list in
`ConversationArea`) keeps only the last inline Kusto embed in document order expanded,
picking it via each embed's registered wrapper element and `compareDocumentPosition`; a
manual toggle overrides that, and an embed outside any provider stays expanded. Its
header retains a `canvas-embed-kusto-connection-slot` into which `KustoView` —
given `connectionInHeader` + `connectionSlot` — `createPortal`s its cluster/database
editors, which stay owned by `KustoView` and are hidden/inert while collapsed.

The SPA client no-emit gate (`npx tsc -p tsconfig.json --noEmit`) is intentionally
scoped to this Canvas/Kusto surface and its imported helpers.

## Source canvas

`features/chat/source-canvas/` renders the docked, read-only source-file canvas for local
file references clicked inside assistant chat responses.

### File rendering

`previewResponse.toFileBlob` maps preview responses to the shared `FileBlob` contract.
`useSourceCanvasContent` carries the content, encoding, and MIME type through
`SourceCanvasPanel` and `SourceCanvasBody` into `shared/file-viewer/FileViewer`.
Image responses render as base64 data-URL images, including SVGs; oversized or malformed
image previews surface the panel's error state. Text uses Monaco or the rendered/raw
Markdown toggle. Line highlighting applies only to text.

### Link delegation

Global delegation in `shared/file-path/file-path-preview.ts` normalizes bare
`.file-path-link` spans, shared renderer `.md-link` spans, and local Markdown
`<a href>` anchors into one file-reference path. Bare prose linkification keeps
terminal punctuation outside the clickable span and its metadata; explicit Markdown
hrefs and paths inside code or preformatted blocks stay literal. Forge protects
explicit Markdown destinations before bare-path matching. Local anchors in rendered
previews share the delegate; hashes, downloads, external links and modified clicks
retain their existing handlers.

Plain clicks (and keyboard activation) on HTTP(S) web links open a panel browser tab
through `requestPanelBrowserTab` (`OPEN_BROWSER_URL_EVENT`) on the desktop. Chat links
(`.chat-message`) use the dock target as owner. Markdown canvas previews send an explicit
owner: the canvas clone and route plus the hosting panel's scope and chat; only the panel
with that scope takes it. Modified clicks, downloads, link-handler URLs, same-origin app
URLs, non-HTTP schemes, no hosting panel or no desktop browser view keep the default
`target="_blank"` behavior.

`MarkdownFileLinkScope` claims the bubbling `coc-open-file-reference` event for
file/canvas previews before the chat fallback. It binds the displayed file directory
and concrete owner, reads roots on that server, and uses `resolveChatFileLink` plus
`openUnifiedPanelTab`. Unmount/owner changes cancel pending reads. A single `:line`
link opens as a one-line highlight range. The tab store activates and reveals repeat
links and ranges without replacing buffers. Non-hosted source
docks use their existing navigation callback; standalone canvas previews show
`PreviewPane` in a floating, read-only workspace preview. Errors stay in that surface.
A clicked `.md-link` with a `canvas://<id>` or `artifact://<id>` href fires `coc-open-canvas-reference`
instead of the file event; the scope opens the same tab as the embed's "Open in
panel" through `openCanvasLink` (owner = the displayed clone, or its remote clone
key). The embed passes the loaded record type, so static records open on the Artifact
page; a clicked `artifact://` link always does. Notes Ctrl/Cmd+click does the same with
`Link` allowing the `canvas` and `artifact` protocols.
Without a hosting panel showing a chat, the click declines (scope shows an error,
Notes is a no-op); it never resolves a file or calls `window.open`.

With `SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS` enabled, user/assistant file clicks and
portaled tool previews dispatch `coc-open-source-canvas` with originating chat,
workspace, source-file, and line/range metadata. File URIs and GitHub line hashes
normalize through the shared parser. `ChatDetail` uses `resolveChatFileLink` to open
or focus a permanent right-panel tab; group ownership is preflighted without reading
content. Outside-root and group-probed paths use read-only workspace preview tabs.
Directories reveal the owning Explorer folder. Hosted resolution errors are surfaced,
not redirected into another column. Without a matching panel, the source dock remains;
flag-off and non-chat links use `MarkdownReviewDialog`.

File-backed plans use the same routing with `kind: 'note'`, preserving editable
workspace-owned note tabs and concrete remote routes. Inline thumbnails, lightboxes,
tables, and canvas embeds stay inline. CSV files render as text; PDF, Office, media,
and archives have no general file viewer. File tabs offer Download for unsupported,
oversized, and binary previews through the same owning server's authorized endpoint.

With `features.htmlPageTab` on in the desktop host, assistant `.html`/`.htm`
links resolve through `resolveSourceCanvasTarget` and open through
`window.cocDesktop.htmlPage.open`; repo-group relative paths first use the
preview endpoint to identify the owning member. The owning local server then
canonicalizes and authorizes the absolute path through `files/html/resolve`;
workspace roots, repo output data, OS temp, `~/.copilot`, `~/.codex`, and
`~/.claude` are eligible HTML roots. The desktop host checks that the approved
path still names an existing HTML file. A successful open emits `coc-open-html-page` with
`{ pageId, filePath, wsId, scopeWsId }`; the owning right panel claims the
event and opens a workspace-scoped, session-only tab. Without a matching panel
the native view closes and the ordinary source-canvas event fires. Rejected,
unresolved, remote, and browser-hosted links use that source-canvas path too.
The page tab's View source action carries `forceSourceViewer` and the selected chat:
a matching host opens a read-only source tab, and non-hosted chats use the source dock.

Separately, the shared `MarkdownView` intercepts assistant-prose deep-links with
`#/process/<id>`, `#/session/<id>`, or `#/processes/<id>` hrefs; the router resolves the
owning workspace from cached queue/history state (falling back to the selected workspace)
and normalizes the URL to `#repos/<workspace>/<chat-tab>/<id>` (see [routes.md](routes.md)).

### Path resolution

The resolver keeps an explicit workspace hint when its root contains the resolved absolute
path. When the hinted root does not contain the path, the longest matching known workspace
root wins; if no root matches, the hint remains the fallback. This routes absolute member-repo
paths from repo-group chats to the owning workspace. Relative paths resolve against
`sourceFilePath`; otherwise ordinary workspace refs anchor at the workspace root while
repo-group refs stay relative for the preview endpoint's ordered live-member probe.
Each candidate must land inside a live group member; sibling references such as
`../other-repo/src/file.ts` report the containing member as owner, with the most
specific root winning. Candidates outside every live member are excluded. Metadata
resolution and downloads also validate realpath containment.

WSL workspaces on a Windows host have a `\\wsl$\<distro>\...` root. `react/utils/path-resolution.ts`
keeps that UNC prefix through relative resolution and tilde expansion, and the resolver
re-roots plain Linux paths (`/home/u/repo/...`, what WSL agents emit) onto a workspace share
when the result lands inside that root. The preview endpoint applies the same re-rooting
server-side through `resolveRequestedFilePath` (`server/tasks/tasks-handler-utils.ts`).

`useSourceCanvasContent` folds remote-server workspaces (which live in the repos list, not
`state.workspaces`) into the resolver's workspace set and fetches the preview through
`getCocClientForWorkspace(wsId)`. It adopts the response `path` and `resolvedWorkspaceId`,
then derives the owning member root for the panel header, copy path, and clone-routed Reveal
action. Shared React and delegated hover previews use the same resolver. Group-scoped
Markdown links open in the read-only viewer so member probing never widens a write route.

### File switcher

`ChatDetail` derives switcher candidates in memory from the conversation's loaded assistant
turns using the same markdown/file-link metadata as click handling: notes and folders
excluded, normalized workspace/path identities de-duplicated, latest line/range kept,
newest-first. Selecting one replaces the active canvas with that candidate's workspace and
line/range. **The candidate list is never written to browser or disk storage.**

### Repo attribution (repo-group chats)

`repoAttribution.ts` labels a previewed file with its owning member repo whenever the chat
workspace is a `group-…` id (or the resolved workspace differs from the chat's). The header
shows a chip (`source-canvas-repo-chip`) with the member's name — falling back to its root
basename, then its id — and a colored dot; the switcher groups options under per-repo
headers (`source-canvas-file-group-<wsId>`) and marks the active row with the same accent.
Colors come from `getRepoAccentColor`, an FNV-1a hash of the workspace id over a fixed
VS Code-ish palette, so a repo keeps one color in both themes with no shared state.

A conversation source file carries the GROUP workspace id, so the owning member is unknown
until the preview endpoint probes the members. `SourceCanvasPanel` therefore records each
`resolvedWorkspaceId` per file key as files get opened (memory-only, no batch round trip);
files not opened yet sit in a neutral "Other" bucket at the bottom of the switcher. Plain
single-repo chats show no chip and keep the flat switcher list.

The folder explorer uses the same resolver. A relative group folder first goes through the
preview endpoint to obtain its absolute member path and `resolvedWorkspaceId`; the root and
all lazy child calls then use that member's clone-routed `explorer.tree` client and
repo-relative paths. The workspace root is sent as `.`, while outside-root paths stay
absolute so the server guard can reject them clearly.
