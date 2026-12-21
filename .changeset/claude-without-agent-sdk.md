---
"@plusplusoneplusplus/coc-agent-sdk": minor
"@plusplusoneplusplus/coc": patch
---

Claude no longer needs `@anthropic-ai/claude-agent-sdk`: rewind and fork use Claude Code's own fork, the pinned CLI binary packages are optional dependencies, and Claude chats record their rewind anchor again (rewind failed with "no captured rewind anchor").

Claude `/compact` now runs in the chat's folder (it ran in the server's folder, so it saw the wrong AGENTS.md and wrote a pending fork's transcript under the wrong project), pending forks live under the server's data dir, and the "no rewind point" error reads plainly.
