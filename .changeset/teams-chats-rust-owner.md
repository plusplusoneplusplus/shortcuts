---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The Messages view's Teams chats can be owned by `coc-server` (`COC_STORE_OWNER_TEAMS_CHATS=server`): the sign-in, the live connection and the message store move there together, and it can answer their `MessagingService` methods itself (`COC_SERVICE_OWNER_MESSAGING_SERVICE=server`). Both switches default to `node`. Live updates still reach clients through the Node server.
