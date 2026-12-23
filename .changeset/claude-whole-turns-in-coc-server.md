---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

With `COC_TURN_OWNER_CLAUDE=server`, coc-server runs whole Claude chat turns: the Claude Code CLI, its frames, time limits, background tasks, Stop with the CLI's process tree, messages sent into the turn, and the live sessions of pinned chats (`RemoteClaudeRun`, `closeRemoteClaudeSessions`). Node prepares the turn and answers permission prompts and the tool inventory. `RemoteClaudeTurn` and `RemoteClaudeQuery.beginTurn` are gone. Off by default.
