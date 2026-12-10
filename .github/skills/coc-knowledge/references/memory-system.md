# Memory System

CoC no longer ships a fact store. The Memory V2 system (the `coc-memory` package, the
`save_memory` / `recall_memory` tools, the per-turn memory snapshot, its REST routes and the
dashboard Memory workbench) was removed. What remains is small:

## Forge memory primitives

`packages/forge/src/memory/` exports:

- `BaseFileStore`: serialized, atomic (tmp file + rename) JSON writes for file stores.
- `computeRepoHash` and the `RepoInfo`, `GitRemoteInfo` and `MemoryLevel` types.

## Memory config

`packages/coc/src/server/memory/` serves `GET` and `PUT /api/memory/config`
(`memory-config-handler.ts`). The `coc-client` `memory` domain wraps both calls.

## Built-in CLI memory tools

Provider CLIs have their own memory tools (`store_memory`, `vote_memory`, `save_memory`).
`chat-turn-context-builder.ts` excludes them, with the other mutating built-ins, from PR
outcome review turns.
