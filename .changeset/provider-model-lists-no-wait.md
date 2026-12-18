---
"@plusplusoneplusplus/coc": patch
---

Opening a chat no longer waits for provider model lists: an expired list is answered at once and refreshed in the background, lists load at startup, a provider that fails is retried after 30 s instead of on every call, and the chat page asks for provider details after its messages.
