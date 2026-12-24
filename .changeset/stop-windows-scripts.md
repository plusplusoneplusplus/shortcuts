---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": minor
---

On Windows, stopping a shell script that coc-server runs (off by default) also ends programs that Git's shell started without a running parent. Before, such a program kept running, and the chat of the script hung until it ended.
