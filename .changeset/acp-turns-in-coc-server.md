---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

coc-server can run the Node server's ACP (Freehand) chat turns: with `COC_TURN_OWNER_ACP=server` the agent process, its session, prompt, updates and permission answers, and the availability check, run in coc-server (`store/acp_turns/*` on the internal channel, `RemoteAcpTurn`), while Node keeps the callbacks, tool bridge, timers and usage. When coc-server cannot run it, the turn fails naming the switch; it never runs in Node. Off by default.
