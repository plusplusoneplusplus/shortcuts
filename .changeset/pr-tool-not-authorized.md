---
"@plusplusoneplusplus/coc": patch
---

`create_pull_request` now reports a refused push or PR call as `not-authorized`, naming the permissions CoC's connected account is missing, and agents are told to report PR failures instead of handing the PR to another chat.
