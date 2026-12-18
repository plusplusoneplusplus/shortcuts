# Memory Primitives

### Forge file-store helpers

`packages/forge/src/memory/` exports `BaseFileStore` for serialized atomic JSON
writes, `computeRepoHash`, and the `RepoInfo`, `GitRemoteInfo` and `MemoryLevel`
types. These are storage utilities, not a CoC fact-store pipeline.

### Provider memory tools

Provider CLIs can supply memory tools such as `store_memory`, `vote_memory` and
`save_memory`. `chat-turn-context-builder.ts` excludes mutating built-ins,
including these tools, from PR outcome review turns.
