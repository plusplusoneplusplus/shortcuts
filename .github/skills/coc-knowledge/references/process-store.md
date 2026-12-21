# Process Store

`ProcessStore` (`packages/forge/src/process-store.ts`) is the durable record of chats. The only production implementation is `SqliteProcessStore` over `~/.coc/processes.db`, running on native SQLite from `coc-native`. Tests use in-memory fixtures.

## What it holds

| Data | Notes |
|------|-------|
| Processes | Metadata, status, model, usage, pin, archive, read state, active provider session |
| Conversation turns | Content, tool calls, provider, per-turn pin and archive |
| Full-text index | Transcript and title search |
| Queue tasks, schedules, crons, wakeups | Restored after a restart |
| Task groups | Parent and child runs, and chat folders |
| Chat bindings | One chat per commit, pull request, work item or note |
| `documents` table | Small JSON records, such as sandboxes, remote servers, comments and delegated jobs |

The schema and migrations belong to Rust: `packages/coc-native/rust/core/src/store/schema.rs`. Databases older than the supported floor refuse to open with an upgrade message.

## Rules

- Conversation state lives here, never in an executor or provider session.
- Add small per-workspace records with `DocumentCollection`; do not create a new JSON file or table.
- Read history in bounded pages (`getProcessHistory`). Loading full transcripts for lists or streams is a performance bug.
- Heavy reads run on the native read pool. Synchronous reads on the server thread must stay index-only.
- Archived and deleted turns are excluded from history, search and prompt context.
- Startup finalizes runs left `running` by an unclean shutdown, then restores queued ones.

## Compaction

`/compact` and automatic compaction rewrite a chat's provider context and add a compaction marker; the transcript is kept. Copilot and Claude compact inside their own session. For other providers CoC queues a compaction task ahead of the chat's next turn. Orchestrated threads turn on auto-compaction by default.

## Events

The store emits per-process output (tokens, tools, status) and global lifecycle changes. Both feed [streaming](streaming-architecture.md).

## Memory files

`forge/src/memory` has the file primitives for bounded memory. Provider built-in memory tools stay off so that memory remains under CoC's control.
