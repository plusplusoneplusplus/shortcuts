---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-native": minor
---

With `COC_STORE_OWNER_PR_WATCHES=server`, coc-server links the pull requests a chat opened to it when a turn ends, and turns auto-fix on for those of a project's thread, once each across restarts. It looks after every turn, so a pull request opened in a later message with `gh pr create` is found too.
