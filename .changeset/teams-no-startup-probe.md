---
"@plusplusoneplusplus/coc": patch
---

CoC no longer contacts Teams at server start to find the Teams region. It looks only when Messages asks for its status, so a server that doesn't use Teams never reaches Teams.
