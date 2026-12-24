---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_PR_WATCHES=server`, a pull request fix that a restart kept from its chat goes out right after the restart. It used to wait for the next look at the pull request, and tries that a restart cut off counted as failed.
