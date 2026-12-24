---
'@plusplusoneplusplus/coc-native': patch
---

A chat whose turns coc-server runs (`COC_TURN_OWNER_<PROVIDER>=server`) can go on after a later message failed. It was marked as a stopped chat that cannot be continued, and refused every further message.
