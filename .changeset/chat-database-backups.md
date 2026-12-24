---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc-desktop": minor
---

When coc-server owns the chat database (off by default), it also backs the database up before every later format upgrade and keeps only the newest backup. It deletes a backup after 30 days, unless the database is damaged. When the database can't be moved or upgraded, the desktop app's error screen has a button to open CoC with the old server.
