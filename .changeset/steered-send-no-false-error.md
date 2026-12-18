---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

A message sent while a chat is still working no longer shows a false error with a Retry button. If the server accepted a message, a retry of the same message does not send it twice. After Stop, the "still running" task card goes away, and one background task is counted once instead of under both its tool-call id and its shell id.
