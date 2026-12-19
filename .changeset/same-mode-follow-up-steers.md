---
"@plusplusoneplusplus/coc": patch
---

A message the project chat sends to a running thread now joins that thread's current turn even when it names the mode the thread is already in (for example `mode: "autopilot"` to an autopilot thread). Before, any named mode made the message wait for its own turn. Only a real switch to another mode still waits.
