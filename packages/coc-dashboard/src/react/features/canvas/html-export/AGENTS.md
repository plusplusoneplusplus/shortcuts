# canvas/html-export

Client-side export of one self-contained `.html` snapshot. The raw `content` download in `useCanvasExport` stays the re-import path. Kusto and extension runtime records have no HTML export.

## Layers

| Layer | File | Role |
|-------|------|------|
| A | `buildCanvasHtmlDocument.ts` | Pure serializer. Inlines CSS and image data URIs. Source sits in a non-rendering `<script id="source">`. |
| B | `assets.ts` | `collectImageRefs` / `resolveAssets`. A failed fetch is a warning, not a throw. |
| C | `mermaid.ts` | Injected `api.render` to inline SVG. Runtime is not shipped. Failure becomes a code block plus a warning. |
| D | `excalidraw.ts` | Injected `exportToSvg`. This file does not import Excalidraw. |
| E | `exportCanvasAsHtml.ts` | Markdown is B→C→bake→A. Code is A. Excalidraw is D→A. Never throws. |
| F | `htmlExportDeps.ts`, `useCanvasExport.ts` | Production deps. `exportToSvg` and mermaid are lazy imports. |

`ExportCanvasAsHtmlDeps` injects `renderMarkdown`, `fetch`, `mermaidApi`, `exportToSvg`, `triggerDownload`, and optional `getMathCss`. Markdown math CSS comes from `getExportKatexCss` (`shared/math/katexCssExtract.ts`), which reads already-inlined `data:` font rules. A throwing provider ships unstyled math.

## Constraints

- `@excalidraw/excalidraw` cannot load under Node ≥ 24. Do not import it from a node test.
- No `Date.now()` or `Math.random()`. Same canvas, same bytes.
- Output must work from `file://` with no `/api/…`, `.attachments/`, external stylesheet or script, or absolute filesystem path. The only permitted `http(s)://` strings are XML namespaces.

## Tests

`packages/coc-dashboard/test/node/client/canvas/`, vitest project `dashboard-node`. jsdom is per-file where DOM is required.

`npx vitest run --project dashboard-node test/node/client/canvas/htmlExportPipeline.test.ts`

Client typecheck: `npm run typecheck -w packages/coc-dashboard`.
