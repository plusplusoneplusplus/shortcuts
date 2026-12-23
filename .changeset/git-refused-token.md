---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

When GitHub or Azure DevOps refuses the token of the account chosen for a repo, fetch, pull, push and clone now fail with that error. Before, Git went on to the computer's own sign-in and could act as someone else. Repos without a chosen account keep using the computer's sign-in.
