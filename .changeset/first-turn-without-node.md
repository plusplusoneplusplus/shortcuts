---
"@plusplusoneplusplus/coc-native": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server also does what is around a new chat's first turn: it finishes the chat's record, stores the message, hands the turn over with its settings and skills, and settles the chat when the turn fails. Later messages, chats in projects and sandboxes, and plans that wait for a pull request still fail with an error that says so.
