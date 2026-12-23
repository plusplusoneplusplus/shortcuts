---
"@plusplusoneplusplus/coc-native": patch
---

`coc-server` now logs the first call it answers itself for each method, and every 10 minutes how many calls it answered and how many it left to the Node server, per method. This makes it clear which switched-on services are actually in use.
