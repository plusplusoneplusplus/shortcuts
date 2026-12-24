---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

When coc-server admits chat app requests (`COC_STORE_OWNER_MESSAGING=server` with `COC_STORE_OWNER_CHAT_DELIVERY=server`, off by default), a request to a sandbox chat now has its sandbox checkout made ready before it is queued, runs in its sandbox and goes to the sandbox's queue, as Node's queue router does; a sandbox that can't be made ready refuses the request with Node's reason. A request whose workspace has no folder goes to the server's working directory, as in Node.
