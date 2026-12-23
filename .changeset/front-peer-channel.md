---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

New switch `COC_STORE_OWNER_PEER_CHANNEL=server` (off by default): coc-server keeps the event channel to other CoC servers and answers `PeerService` itself, while the handlers still run in Node. Node no longer opens `peer-channel.db` with the switch on.
