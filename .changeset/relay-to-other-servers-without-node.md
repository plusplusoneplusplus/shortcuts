---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A CoC server that runs without Node passes a page's requests on to your other CoC servers, so a dashboard opened at another address than localhost shows their repos and chats too. Over `/mcp` it names the ids of other servers' repos and chats, and an unknown `/api/` address is answered with 404.
