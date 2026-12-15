---
"@plusplusoneplusplus/coc-agent-sdk": patch
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-api": patch
"@plusplusoneplusplus/coc-shared": patch
"@plusplusoneplusplus/forge": patch
---

Claude chats waiting only on background tasks now take new messages at once. When the reply is done and only background shells or agents keep the turn open, a steered or queued message goes straight to the agent instead of waiting (up to an hour) for the tasks to end. Stop now ends the chat's whole Claude process tree (background shells and their children, also ones already detached from it) on Linux, macOS and Windows, and touches nothing outside it. Stop puts the messages you queued back in the message box instead of dropping them; messages CoC queued itself (thread results, relays from other chats, PR auto-fix and cron prompts) stay queued and are delivered after the chat's next turn. Stop clears the "waiting for background tasks" state, and a stopped thread shows as Stopped, not Resolved. A chat whose reply is finished but whose background work (such as a dev server) still runs shows as "Finished · still running" with the running tasks listed and a Stop tasks button. Stopping in that state (the button or the chat's Stop) ends the tasks and finishes the turn as Done, so its result is reported as usual.
