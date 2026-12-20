# CoC Task Comments

Inline comments on task results, anchored to selected text, for review and
AI-assisted follow-up. Comments are persistent, categorized, and local to the
workspace.

## Authoring flow

Open a task result in the task viewer (`coc serve`), select text, and press
`Cmd/Ctrl+Shift+M` — the only bound shortcut, and only active while a task result
is open. Pick an optional category, enter the text, and submit. The comment then
renders inline in the viewer and in the comments panel.

Categories are `bug`, `question`, `suggestion`, `praise`, `nitpick`, and
`general` (the default). They drive filtering and per-category counts in the
filter bar; a status filter selects open, resolved, or all.

## Anchoring

Each comment anchors to a text range via content fingerprinting plus surrounding
context (`contextBefore` / `contextAfter`). Server relocation uses coc-native's
Rust five-strategy anchor matcher with UTF-16 offsets and hashes; the dashboard
keeps coc-shared's TS matcher with Rust-generated contracts. Fuzzy matching
relocates the anchor when content shifts, so comments survive a task re-run. Heavy modification can
break relocation; the originally anchored text stays stored on the comment and is
displayed on the card either way.

## Storage

Task and diff comments live in the shared SQLite `documents` table
(`BaseCommentsManager` over `DocumentCollection`), collections `tasks-comments`
and `diff-comments`. Each record holds every comment for one key: the SHA-256 of
the task file path, or of the diff context for diff comments. Note comments
(`kind=note`) keep a `<note>.comments.json` sidecar so they travel with the
notes repo: `{ version: 2, comments: NoteComment[] }`, the same comment +
replies shape (plus a text `anchor`). Notes under the managed data dir keep the
sidecar next to the note; any other note (repo-folder roots, workspace files)
stores it under `repos/<ws>/notes-comments/` so the repo stays clean
(`resolveNoteSidecarPath`). Version 1 sidecars (threads of messages) are read
as v2, first message as the comment and the rest as replies by `You`, and are
rewritten as v2 on the next change. Artifact and canvas comments
(`kind=artifact`) live in the record's `comments.json` in the same shape
(status may also be `sent`), so they move and are deleted with the record;
entries from before the shared model (`anchorText`/`body`, short ids) are read
with a stable derived UUID and saved in the new shape on the next change.
Comments are metadata only — they never affect task execution or pipeline
results.

The first time a workspace's comments are touched, its old JSON folder
(`{dataDir}/repos/{workspaceId}/tasks-comments/` or `.../diff-comments/`, one
`{key}.json` per key) is imported in one transaction and renamed to
`<folder>.imported` as a backup; unreadable files are skipped and logged. A
record looks like:

```json
{
  "comments": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "text": "This function needs error handling",
      "category": "bug",
      "status": "open",
      "anchor": {
        "startLine": 42,
        "endLine": 45,
        "startColumn": 0,
        "endColumn": 25,
        "text": "function processData(input) {\n  return input.map(x => x.value);\n}",
        "contextBefore": "// Process input data",
        "contextAfter": "// Return results",
        "fingerprint": "a1b2c3d4"
      },
      "createdAt": "2026-01-15T10:30:00.000Z",
      "updatedAt": "2026-01-15T10:30:00.000Z"
    }
  ]
}
```

## CommentService

Task, diff, note and artifact comments are served by the Connect
`CommentService` (see [rest-api.md](rest-api.md#services)); the dashboard calls
it through `commentsApi(client)` (`src/react/api/comments.ts`). Kinds plug in
through `CommentKindHandler` in `server/comments/comment-ops.ts` by reading and
writing a target's comment list; `createCommentOps` owns validation, CRUD,
reply add/edit/delete, Ask AI and change notifications once. The notes editor keeps a note comment as a thread
(`features/notes/noteCommentsApi.ts`): the comment is the first message, replies
follow, and deleting the first message deletes the comment.

Every kind renders on one card, `tasks/comments/CommentCard.tsx`: task panels,
diff overlays, the notes `CommentsSidebar` (a thread maps to the card as comment +
replies) and the artifact `CanvasCommentsPanel`. Actions appear only when their
callback is given (resolve/reopen, edit, Ask AI, reply input, reply edit/delete);
`selected` highlights the card, and a `sent` status shows an amber dot.

## AI prompt generation

Accumulated comments on a task result generate a structured prompt carrying task
context plus every comment with its category and anchored text, which can be sent
to an AI assistant for automated review. The typical loop is: run a pipeline,
comment issues by category, generate the prompt, iterate until comments resolve.

## Related

- `packages/coc/README.md` — main CoC documentation
- [spa/shell.md](spa/shell.md) — dashboard module layout
- [spa/notes.md](spa/notes.md) — Notes editor comment marks and decorations
