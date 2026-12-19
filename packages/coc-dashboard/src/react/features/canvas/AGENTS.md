# features/canvas

Chat-linked canvas: Markdown, code, SVG, Excalidraw, HTML, image, desktop extension guest, or a live Kusto query.

Hosted by `coc://canvas/<canvasId>` or, for artifact records, `coc://artifact/<canvasId>` (`UnifiedCanvasTab`) or `layout/PopOutCanvasShell.tsx`. Inline embeds are read-only via `shared/CanvasEmbed.tsx`. The chat has no canvas column. Chat actions come from `unifiedChatCanvasActions.ts`. Tab chat, server, or workspace changes remount selection state.

`CanvasPanel.tsx` is a composition root. It resolves `useCocClient(workspaceId)` once and passes that client down. Add behavior in a kernel, pixels in `components/`.

| File | Role |
|------|------|
| `canvas-panel-model.ts` | Pure prompt, filename, kind, and save-state helpers. |
| `hooks/useCanvasRecord.ts` | Load, `reloadNonce`, live reconcile, debounced revision autosave, 409 conflict. |
| `canvasRecordCache.ts` | Page-lifetime LRU of loaded/saved records (`CanvasEmbed` shares it). A reopen paints the cached copy and re-reads in the background; edits typed meanwhile are kept. Only 404/401/403 replace it with an error. |
| `hooks/useCanvasVersions.ts` | Stepper. Restore writes a new revision. |
| `hooks/useCanvasComments.ts` | Comments (`commentAnchor` `''` = whole document). Send uses the host `onSendToAi`; re-reads while any comment is `sent`. Late results stay bound to the original client. |
| `components/CanvasCommentsPanel.tsx` | Comments rail (header toggle). Quotes are highlighted in the Markdown preview with `markQuotedText`. |
| `hooks/useCanvasExport.ts` | Copy, download, Notes, HTML. Browser primitives are injectable. |
| `hooks/useCreateKustoCanvas.ts` | Blank Kusto canvas. `onCanvasCreated` opens a sibling tab. |
| `canvasPopOut.ts` | Window `coc-canvas-<id>` on the owning workspace. Repeat click focuses. |
| `html-export/` | Offline HTML pipeline. Own AGENTS.md. |

## Rules

- Do not import `getSpaCocClient` from a kernel. `KustoView` uses the panel `routingRef` (`null` is page origin). Fence: `CanvasPanel-remote-workspace.test.tsx`.
- A `remote:<server>:<workspace>` routing ref whose server is not registered renders `RemoteServerPending` (loading, then "can't be reached") instead of the panel. `useCocClient` would fall back to this machine. A key for a workspace the registry lacks (a sandbox's) routes to the server it names (`lookupServerBaseUrl`).
- Report embeds carry a durable source identity and workspace/chat. Verify the source before and after reading, use raw workspace ids on the wire, and keep their cache identity-scoped. Saved bare links use only server-receipted report provenance; ambiguous, offline and missing sources fail without reading elsewhere. See [artifact ownership](../../../../../../../../../.github/skills/coc-knowledge/references/spa/artifacts.md).
- A newer AI revision while dirty sets `remoteUpdatePending`. `reloadNonce` is ignored while dirty. Only "Load latest" discards local edits.
- Autosave keeps the dirty mark when `draftRef` changed in flight and echoes the local content.
- `loadNonce` starts at 0 and bumps only on a successful load. Kernels skip fetch at 0.
- `viewingVersion` is read-only and hides the selection toolbar.
- Kusto and Markdown wrap state is view-local and never saved into canvas content. Key the Markdown viewer by workspace, routing ref, and canvas id.
- Desktop guests register the canvas header reload icon (disabled while the guest loads; no separate Reload row). Reload confirms shared runtime/input loss, retires the exact owner runtime and reopens saved instances/input. Reload-only markers replace affected guests or show errors. Both channels carry `refreshOnly`; late replies cannot attach. Generated packages share this host and renderer. Runtime identity is never editable or exportable.
- Excalidraw and Kusto skip the Markdown pipeline. SVG classification uses the displayed body. `copilot-extension` never renders as Markdown or editable JSON. Desktop main gates guests on `canvasExtensions.enabled`, not `canvas.enabled`. Only `UnifiedCanvasTab` passes `allowDesktopGuest`. Remote owners never attach a guest.
- Copilot guest recovery preserves saved owner identity and rejects guest-supplied replacement sources; see [canvas runtime](../../../../../../../../../.github/skills/coc-knowledge/references/spa/canvas.md).
- HTML artifacts render only in a `sandbox="allow-scripts"` iframe (`HtmlArtifactView`, also used by `CanvasEmbed`) with `withArtifactCsp` blocking the network. Never add `allow-same-origin` or render artifact HTML through the Markdown pipeline. Its CSP mirrors the server's `ACTIVE_ARTIFACT_CSP` (`server/artifacts/artifact-raw.ts`).
- Chat artifact cards and the chat header's Artifacts menu (artifacts + references) come from the transcript (`scanTurnsForArtifacts`), not the API; see `shared/ArtifactCard.tsx`.
- Image artifacts are base64 + `mimeType`, view-only (`ImageArtifactView`); `downloadBlobPartsFor` decodes them for Download file.
- `SvgCanvasView` passes `selectableSelector: 'text, tspan, foreignObject'` and resolves hits with `composedPath()`.
- "New Kusto query" needs `kustoEnabled && kind.isKusto`. The other create path is the right panel `+` menu.

## Tests

`packages/coc-dashboard/test/node/client/canvas/`. Mock Monaco, `@excalidraw/excalidraw`, and the HTML-export orchestrator. They cannot load under Node.
