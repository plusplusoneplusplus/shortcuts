---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc-agent-sdk": patch
---

Claude turns now read the Claude Code CLI's frames in Rust (`NativeClaudeTurn`): reply text, tool events, background tasks, compaction, usage and when a turn settles are decided natively. The TypeScript prompt-delivery, partial-text, compaction and answer-fallback helpers are gone.
