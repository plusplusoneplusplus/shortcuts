---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_ACCOUNT_CHATS=server` (off by default), coc-server keeps the connected Slack and Telegram accounts: their sign-ins, live connections, chats and channels. Together with `COC_STORE_OWNER_TEAMS_CHATS` and `COC_SERVICE_OWNER_MESSAGING_SERVICE` it also answers MessagingService for them.
