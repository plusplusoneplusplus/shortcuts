---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Fixes found by running every part of the server in coc-server at once (all of it off by default): a schedule of a repo added since the start runs in that repo's folder, a pin shows in every open window, a chat that a restart cut off says so instead of blaming its AI tool, a message sent just as a reply ends gets its turn, and stopping the server no longer waits for a connection made while it started.
