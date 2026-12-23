---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Fetching only the current branch now uses the repo's connected account, like fetch, pull and push do; before, it used the Git sign-in of the computer. With `COC_SERVICE_OWNER_GIT_SERVICE=server`, `coc-server` also runs fetch, push and (with `COC_STORE_OWNER_GIT_OPS=server`) pull. The default stays Node.
