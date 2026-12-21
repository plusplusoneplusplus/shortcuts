# features/canvas

Views for artifacts and canvases. Overview: [artifacts and canvas](../../../../../../.github/skills/coc-knowledge/references/spa/canvas.md).

- `CanvasPanel.tsx` composes hooks (`hooks/`) and components. It resolves the owner's client once and passes it down; hooks never use the default client.
- An unregistered remote owner shows a pending state, not local data.
- A newer AI revision never replaces unsaved edits. Autosave keeps the edited mark if the draft changed while saving.
- Old versions are read-only.
- HTML artifacts render only in the sandboxed iframe with its content policy, never through Markdown.
- Artifact cards come from the transcript, not from another request.

`html-export/` builds one offline HTML file. The same canvas must give the same bytes, with no external references, and a failed image or diagram becomes a warning instead of an error.

Tests: `packages/coc-dashboard/test/node/client/canvas/`. Mock Monaco and Excalidraw, which cannot load in Node.
