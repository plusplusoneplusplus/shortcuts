---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

coc-server can run the Node server's Claude chat turns: with `COC_TURN_OWNER_CLAUDE=server` the Claude Code CLI process, its stream-json protocol and run rule, and each turn's frame translation run in coc-server (`store/claude_turns/*` on the internal channel, `RemoteClaudeQuery`), while Node keeps the prompt, callbacks, tool bridge, permissions, live sessions and timers. When coc-server cannot run it, the turn fails naming the switch; it never runs in Node. Off by default.
