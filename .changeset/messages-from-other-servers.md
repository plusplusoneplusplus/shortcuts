---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-native": minor
---

With `COC_STORE_OWNER_CHAT_DELIVERY=server`, coc-server puts the messages that projects on other servers send into the project's chat, exactly once across restarts. A message whose turn a restart cut off now also goes on when another project still waits for its reply; it used to stay in the chat, or to be answered as failed.
