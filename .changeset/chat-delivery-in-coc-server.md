---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-native": minor
---

coc-server can put the messages of crons and wake-ups into their chats itself, each exactly once, also when a server restarts in between (`COC_STORE_OWNER_CHAT_DELIVERY=server`, off by default; needs the chat timers, queue and SQLite there too).
