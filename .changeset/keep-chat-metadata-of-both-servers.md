---
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A change to a chat's details no longer undoes one that was made since they were read. While coc-server ran a turn (off by default), Node and coc-server could each lose the other's change, such as the record of a refused dangerous command. A chat with scripts that is opened just as it starts no longer gets an empty reply there either.
