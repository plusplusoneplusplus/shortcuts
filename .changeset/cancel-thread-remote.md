---
"@plusplusoneplusplus/coc": patch
---

A project chat can now stop its own threads that run on another server. `cancel_thread` uses the same server call as the Stop button and says what happened: stopped, already finished, server not reachable, or unknown when the stop answer was lost. Threads of other projects are refused. `send_message` to a running thread now says the message waits for the current turn.
