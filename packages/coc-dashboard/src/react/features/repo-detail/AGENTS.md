# repo-detail

The repo view, the file explorer and the unified right panel.

## Right panel (`unified-right-panel/`)

- It is the workspace's only right panel. Reuse existing views for files, diffs, terminals and canvases; do not add a second one.
- Tools (Git, terminal, settings, notes, automation, canvas, artifact, Ralph) are `coc://` pages, not tab kinds.
- Three identities differ: the **panel scope** (storage; the project in a project view), the **tab owner** (workspace plus route, used for every call) and the **dock target** (where new tabs open). Changing the target never moves open tabs.
- Files, diffs and pastes belong to the selected chat. Hand-opened web tabs belong to the chat that opened them. Pull requests and notes belong to the workspace.
- `unifiedPanelTabsModel.ts` is pure, and no-op updates return the same state object.
- One preview tab per section: a single click replaces it, any other open is permanent.
- Closing checks running terminals, then unsaved edits.
- Tabs mount on first use and stay mounted when hidden. Browser guests survive remounts and chat switches.
- Shortcuts apply only when the panel has focus. Editors and terminals keep their own keys.
- External definitions and pasted content are never saved.

## Explorer

- The tree updates from server events and re-reads only loaded folders.
- Search and Quick Open run on the server. Drop replies that are not for the newest query.
- A reload keeps the buffer until new content arrives, and asks before replacing edits.
- Repo saves send the revision read and keep edits on conflict. Viewing the disk version never advances that revision; only a reload or an accepted save does.
- Very large files open truncated and read-only. Trusted and external paths are always read-only.
- Deleting needs a real workspace, and stops when there are unsaved edits.

## Tests

`packages/coc-dashboard/test/react/workspace-right-dock/`, plus the explorer and Quick Open suites. A collapsed panel is hidden, so role queries need `{ hidden: true }`.
