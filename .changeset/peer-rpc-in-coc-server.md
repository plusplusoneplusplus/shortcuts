---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_PEER_CHANNEL=server` (off by default), coc-server checks each call another CoC server makes over the event channel (`rpc.call`): who may call and which methods and bodies are allowed. It answers the call with its own handler when it has one, and otherwise hands the checked call to Node's router.
