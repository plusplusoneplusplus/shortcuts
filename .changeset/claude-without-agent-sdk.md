---
"@plusplusoneplusplus/coc-agent-sdk": minor
"@plusplusoneplusplus/coc": patch
---

Claude no longer needs `@anthropic-ai/claude-agent-sdk`: rewind and fork use Claude Code's own fork, the pinned CLI binary packages are optional dependencies, and Claude chats record their rewind anchor again (rewind failed with "no captured rewind anchor").
