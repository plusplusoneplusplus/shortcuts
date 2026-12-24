---
"@plusplusoneplusplus/coc-native": patch
---

With coc-server reading Teams (off by default), Admin shows `@coc` commands and Robot reactions as off right after they are turned off. A read that was still under way could show "degraded" until the next change.
