# Dashboard SPA - Notes

Paths are relative to `packages/coc-dashboard/src/react/` unless qualified.

### Hosts and selection

`NotesView` supports route-owned selection (`navigation: 'url'`) and independent
panel selection (`'local'`). The unified right panel hosts `coc://notes` or an
encoded note path, scoped to its concrete workspace. A missing selected path
clears local selection without activating the tab.
Container layout uses the host's measured width rather than window breakpoints.

### Collection roots

Server `notes/notes-paths.ts` owns managed storage.
`notes-root-resolver.ts` selects managed, configured and task-derived roots;
`useNotesRoots` loads them through the selected workspace's server.
`features/notes/notesFiles.ts` uses Connect `FileService` with a `NOTES` root for
trees, content, mutations, attachments, search and chat bindings.
`features/notes/notesGit.ts` uses GitService for note history and Git operations;
the background Git mirror is described in [Notes Sync](../sync.md).

Managed roots create the protected `Plans` system folder. The server rejects
deleting that folder but permits deleting its children. Task-derived roots
remain outside bulk collection removal. Bulk delete plans exclude system
folders and descendants already covered by another selected folder, retain
per-path failures and refresh after the batch.

All file, folder, comment, search and image actions carry the active root.
Workspace/root request generations reject stale tree responses.
If a root disappears, Notes selects the managed root and clears file selection.
Notes Chat and AI page creation require the managed root.

`NotesSidebar` stores expansion and scroll state by workspace **and** root:
`coc-notes-expanded-<workspaceId>-<rootId>` and
`coc-notes-scroll-<workspaceId>-<rootId>`. Hydration waits for the scoped tree
without writing another root's state.

### Editor lifecycle and saves

`NoteEditor` keeps `RichEditorCore` mounted during loads. One hydration path sets
Markdown without emitting updates, resets history/selection, rebuilds the TOC
and restores comment anchors. Pending hydration belongs only to the latest
document and waits for editor readiness.

Workspace-owned `notes-changed` invalidations refresh matching notes;
an empty `changedPaths` requests a full rescan. Save echoes and unsaved edits
retain their reload guards. Stale saves expose current content/mtime through
the notes adapter's conflict response.

Hosts use `onDirtyChange` and `onRegisterSave` for close guards.
The registered save awaits `flushSave` and checks whether a pending write
remains: `flushSave` records its errors in save state rather than rejecting.
`onFlushSave` separately supports save-before-send.
See the [panel rules](../../../../../packages/coc-dashboard/src/react/features/repo-detail/unified-right-panel/AGENTS.md).

### Editor integration

`RichEditorCore` wraps tiptap-react's `RichEditor`, adds CoC extensions and
dialogs, and routes links through CoC's link handler.
Read-only hosts disable editing callbacks and paste/drop overrides.
Paste-preview hosts hydrate content without note I/O or save ownership.

`features/notes/editor/NoteEditorToolbar.tsx` composes imported formatting,
table and find/replace controls with CoC's `ToolbarHostActions.tsx`.
It subscribes once through `useEditorTransactionTick`, before the missing-editor
return, so selection-only transactions update every control.
Host actions are prop-driven; source mode retains them while rich-editor
controls are hidden.

### Markdown and embeds

`features/notes/editor/noteMarkdown.ts` composes the kit codec with CoC note/file
links, side-note definitions, math and embed rules.
CoC PDF wrappers supply `PDF_WORKER_URL`, viewer selection and Quick Ask overlays;
the worker is served at `/pdf.worker.js`. Host CSS owns note/file links, edit
diffs, Quick Ask and pdf.js surfaces outside the shared rich-editor scope.

Saved-plan links use exact absolute paths, forward slashes and angle-bracket
Markdown destinations. Access checks remain server-owned.
Runtime hover hints stay in the live DOM, not saved Markdown.
File-reference tokenization must preserve existing link labels.

## Notes Chat

### Presentation and scope

Notes inherits `features.commitChatLens` through `useReviewChatPresentation`;
Lens-enabled note-producing requests capture that inherited routing in
`context.lensChat`. Notes-specific Lens configuration is not persisted.

`features/notes/hooks/useNotesChat.ts` resolves:

| Scope | Binding and draft identity |
|-------|----------------------------|
| `per-note` | Note path |
| `per-section` | Nearest parent folder; root-level notes use per-note scope |
| `per-workspace` | Workspace; active task ID uses `coc-notes-chat-<workspaceId>` localStorage |

Note and section bindings live in `note_chat_bindings`.
Server `noteSectionPath` and client `noteSectionOf` must derive the same folder.
Folder rename/delete operations include the folder's binding and descendants.
Draft keys encode workspace, scope and path segments to prevent collisions.

### Binding updates

`notesFiles.ts` lists bindings through FileService and writes `note_chat` using
`UpdateFile` with the `note_chat` mask. Widening a chat to section scope adopts
it only into an empty folder binding; an existing section chat wins.
Creating a fresh chat resets the selected scope's binding without deleting
the prior conversation.

### Moving the active note

The initial task captures `context.noteChat.notePath`; follow-ups read
`metadata.notePath` and `metadata.noteTitle`.
`ChatService.UpdateChat` with the `note` mask calls
`processes/chat-message-ops.ts` to retarget the saved conversation.
The operation normalizes the relative path, checks the notes root and restricts
section-scoped chats to their bound folder.

Selection changes are navigation, not turns. `moveChatNote` retargets the
conversation and the next message carries the pending note reference.
Displayed note context is paired with the active task ID and ignores late
snapshots from other tasks; it is not workspace-global localStorage state.

## Tiptap packages

### External ownership

The following built npm dependencies have their own repositories and tests.
CoC integrates their exported contracts; their internal module catalogs and
control layout belong upstream.

| Package | Owned behavior | CoC integration |
|---------|----------------|-----------------|
| `@plusplusoneplusplus/tiptap-kit` | Framework-free extensions, Markdown codec, colors, anchoring and text helpers | Compose host codec/extensions through exported subpaths |
| `@plusplusoneplusplus/tiptap-react` | Rich editor shell, toolbar, TOC, math, Mermaid, code and image controls | Pass host extensions/link handling; import shared styles |
| `@plusplusoneplusplus/tiptap-embeds` | Map, YouTube, PDF and paper components/codecs | Inject URL classification, worker URL, viewer and overlay hooks |

### Dependency and test contracts

The host owns one Tiptap/ProseMirror instance through peer dependencies.
Keep `@tiptap/*` versions aligned in the lockfile. Host-specific APIs, contexts,
feature flags and network access stay in CoC wrappers.
Change/release shared behavior upstream, then update dependencies here.

Tailwind scans installed tiptap-react output; shared editor styles load before
CoC's `noteEditor.css`. Vitest inlines these packages so subpath mocks apply.
Use one partial `importOriginal` mock per subpath.
`test/helpers/tiptap-package.ts` locates installed files for integration tests.
