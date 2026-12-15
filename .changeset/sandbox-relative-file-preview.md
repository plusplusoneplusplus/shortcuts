---
"@plusplusoneplusplus/coc": patch
---

Sandbox chats open repo-relative file links again: clicking a path like `packages/.../RelayRow.tsx` in a sandbox thread (local or on a remote server) no longer says "No workspace root available". The dashboard sends the relative path to the sandbox's server, which reads it from the sandbox's repo checkout that has it.
