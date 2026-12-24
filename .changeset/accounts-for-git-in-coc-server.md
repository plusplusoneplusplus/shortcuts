---
"@plusplusoneplusplus/coc-native": patch
---

Git in terminals and shell scripts that coc-server runs uses the connected GitHub accounts, as it does when Node runs them. Without Node, coc-server also tells Git's credential helper which repo a folder is, moves old tokens to the system's store and deletes old pasted files. Off by default.
