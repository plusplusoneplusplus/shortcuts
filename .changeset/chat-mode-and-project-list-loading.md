---
"@plusplusoneplusplus/coc": patch
---

The chat message box no longer shows "Ask" and the default provider, model and effort while a chat is still loading. It hides these controls and blocks Send until the chat's own settings are known, so an early message keeps the chat's mode. The projects sidebar shows "Loading projects…" instead of "Create your first project" while the list loads, and an error with "Try again" if loading fails. The New chat project picker and the Scheduled button explain the same states.
