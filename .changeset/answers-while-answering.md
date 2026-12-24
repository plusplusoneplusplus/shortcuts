---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

An answer to a second question card is no longer lost when it is given while the chat still works on the answer to the first: it starts the chat's next turn.

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server also takes the answers to cards that no running turn waits for, and adds the repo or folder of a project card that the user allows. There, a message sent in the last moments of a turn no longer stays waiting. A message sent in the first instant of a Copilot turn that coc-server runs no longer reaches the agent before the chat's own message.
