# Dashboard SPA — Artifacts

Artifacts are the file-like records a chat produces: Markdown, code, SVG, Excalidraw,
HTML pages and images. Storage, DocumentService and the raw route are in
[REST API](../rest-api.md#services); the `write_artifact`,
`save_artifact_file` and `read_artifact` tools are in [LLM tools](../llm-tools.md#canvas-tools).
They open as `coc://artifact/<id>` pages in the strip's own Artifacts block and render
through the same `CanvasPanel` shell as canvases ([canvas.md](canvas.md#canvaspanel)).
Kusto and Copilot extension records stay Canvas records.

## Composer commands

The initial and follow-up composers expose `/artifact` and `/canvas` while
the Admin "Artifacts" setting (`canvas.enabled`) is on. Each is a skill-backed prompt directive: the composer
removes the token, selects the bundled skill of the same name, and sends the
remaining request through the normal provider-neutral selected-skill path.
`artifact` picks Markdown, code, Mermaid, SVG, Excalidraw or HTML and writes it with
`write_artifact` (files on disk, such as images, with `save_artifact_file`); `canvas` builds interactive extension canvases with
`extension_canvas` and redirects static requests to artifacts. Neither adds a
route, tool, or storage location. Comment and Ask AI prompts name a static record
as an artifact (`artifactId`, `write_artifact`) and a Kusto record as a canvas
(`kusto_query`).

## Comments

`CanvasPanel` comments (`kind=artifact` on CommentService, stored in the record's
`comments.json`) live in a right-hand Comments rail (`components/CanvasCommentsPanel.tsx`)
toggled by the header comment button, which shows the unresolved count. Selecting text
and choosing Add comment opens the rail with the quote; "+" writes a whole-document
comment (empty `selectedText`). Resolved comments fold under "Resolved (N)". In the
Markdown preview `markQuotedText` (`shared/markdown-document/sourceAnchors.ts`) wraps the
first match of each quote in `span.commented-text`; clicking one opens the rail on its
card, and hovering a card adds `.active` to its text. "Send N to AI" sends the open
comments (with ids) to the owning chat and marks them `sent`; while any comment is `sent`,
`useCanvasComments` re-reads the list every 15 s so `reply_artifact_comment` replies appear.

## Chat cards and header menu

`scanTurnsForArtifacts` (`utils/conversationScan.ts`) reads successful
`write_artifact`/`save_artifact_file` results (bridged `mcp__coc_llm_tools__` and
`coc_llm_tools-` names included; results carry `artifactId`, `title`, `kind`, `revision`).
`ConversationTurnBubble` shows `TurnArtifactCards` (`shared/ArtifactCard.tsx`) under the
assistant turn that wrote them, skipping ids the turn text already embeds as
`artifact://<id>`; the chat header's `ChatArtifactsMenu` lists each artifact once. Both open
the `coc://artifact/<id>` tab through `canvasEmbedTabInput` when the panel shows this chat
(`useUnifiedPanelHostForChat`). A Projects thread uses its `ChatArtifactOpenerProvider`
viewer. Without a viewer, turn cards open the Artifacts page and the header menu uses a
`Dialog` with `CanvasPanel`. Image cards in both lists use `shared/ImageArtifactPreview.tsx`: hover or keyboard
focus mounts a bounded, portaled image preview; leaving, Escape, scrolling, resizing or
opening the artifact dismisses it. Touch keeps the normal Open action. Content loads only
while previewing, through `getCanvas` and the owner/clone-aware client, with raw workspace
ids at the API boundary. Unresolved remote owners wait without reading locally; changed
cards/revisions discard old responses. Loading, unsupported formats and read/decode errors
are shown in the preview.

## Project threads' artifacts

A project thread runs in a sandbox whose hidden workspace (`sandbox-<id>`) owns its artifacts.
Thread reports qualify `artifact://` and `canvas://` markers with `server`, `workspace`
and `chat` query fields: the host's durable identity and the source workspace/chat,
never a URL or registry alias. Inline readers resolve that identity through dashboard
topology, verify it before and after the read, and use raw workspace ids on the wire.
They can read a retained artifact without a registered sandbox workspace. Saved parent
replies containing bare markers recover their owner from server-receipted report turns
(including batches); conflicting owners require opening the source thread, not guessing.
Unreachable hosts, changed identities and missing or purged records show errors without
trying the parent workspace or another server. Cache keys include the source identity.

The project's Artifacts page (`ArtifactsView`) and the strip above its Threads list list them
from the one project thread listing (`listSandboxThreads`, one call per project, run by the
project's own server): each thread and `sandboxChats` entry carries `artifacts` (id, title,
kind, `updatedAt`) read from the sandbox's workspace files, so closed sandboxes still list.
`threadArtifacts.ts` turns them into Files for both views, newest first; the card shows the
thread title, search matches it, pictures one thread saved share one "N images" card (the viewer adds previous/next; a search or the Images filter groups what matches), and the viewer's "Open chat" goes to that thread. An offline
host adds the "Could not read ..." line and never delays the other sources (the thread read is
its own timed job). Normal sandbox release retains chat records, artifacts and revisions
outside the worktree. Deleting a thread drops its link, so its cards disappear; an explicit
purge deletes that sandbox's workspace data, including artifacts and revisions.
Opening one from the page reads it from the server in the link's `remote:<server>:sandbox-<id>` key: the clone registry routes an unregistered workspace key to its server, and `CanvasPanel` waits (then "can't be reached") while that server is unknown, so a read never falls back to this machine.

## Kinds

### Code and SVG

`type: 'code'` canvases use `MonacoFileEditor` (shared with the repo explorer) in Edit
mode with the same debounced autosave.

`language: 'svg'`, or `xml`/unset content whose trimmed source starts with `<svg`, mounts
`SvgCanvasView` instead: rendered by default with a source view, downloading the raw
persisted source as `image/svg+xml`. It inserts only `sanitizeSvg` output into a
ShadowRoot; invalid SVG shows the sanitizer error and escaped source. A drawing larger than the
viewport opens fitted (`fitToView`); the header's − / % / + controls zoom, and the % label refits.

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
