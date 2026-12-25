---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With chat turns in coc-server (`COC_TURN_OWNER_*=server`), stopping the server in the middle of a reply ends the agent and everything it started for that reply; Claude used to go on and could finish a command although the chat said it was interrupted. A small watcher process does the same when the server is killed. Commands that an earlier reply left running stay. A Copilot reply cut off by a stop is no longer stored as complete, so the chat continues after the restart. A stopped Copilot turn no longer sometimes shows a command as still running that Stop was ending.
