---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

With `COC_TURN_OWNER_COPILOT=server` (off by default), coc-server runs a whole Copilot chat turn: session set-up and resume, the read-only sandbox, prompts, streaming, tool records, todos, compaction, usage, steering, stop with its shells, time limits and the retry on Auto. Node still starts the CLI, bridges CoC's tools and answers permission, ask_user and MCP sign-in questions. Also fixes two calls Node sent to the Copilot CLI under a wrong name: the sign-in page for an MCP server, and switching off Autopilot's automatic continuations when a turn makes no progress.
