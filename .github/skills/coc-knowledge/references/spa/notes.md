# Dashboard: Notes

Notes are Markdown files in a workspace's managed folder, in folders the user adds, or in task folders. `features/notes/` has the browser and editor; the server owns path checks (`server/notes/`).

## Editor

The rich editor comes from the external Tiptap packages, which own the editor, Markdown codec and embeds. CoC adds links, comments, side questions and saving. Keep all `@tiptap/*` versions aligned, and change shared editor behavior upstream.

- Loading a note must not mark it as edited.
- Saves carry the last known revision. A conflict offers both versions.
- Closing or switching waits for the pending save and keeps the text if it fails.
- Saved links to plans use absolute paths with forward slashes in angle brackets.

## Notes chat

A note, a folder or the whole workspace can have one bound chat. Moving or renaming the note keeps the binding. Selecting another note changes only the context of the next message.

## Sync

My Work notes can sync with a user-supplied Git remote. `server/sync/` keeps a mirror clone and runs ordered ticks. The order protects against data loss; read the [sync rules](../../../../../packages/coc/src/server/sync/AGENTS.md) before changing it. Failed ticks back off, and conflicts are resolved by AI with a simple fallback and an audit record.

Task files and their comments use the same editor and the shared comment service.
