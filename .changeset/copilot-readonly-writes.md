---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

Copilot chats can no longer write files inside folders added as read-only: the edit tool's write request is refused, with a note telling the model the folder is read-only, even when Copilot's own sandbox would have let it through.
