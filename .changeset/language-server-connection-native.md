---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Language-server processes and their JSON-RPC connection now run in Rust: the spawn, `Content-Length` framing, request ids, deadlines that pause while a server indexes, cancellation and the exit (`LanguageServerConnection` in coc-native). The browser/host URI mapping moved too (`toServerUri`, `toBrowserUri`, `translateUrisToServer`, `translateUrisToBrowser` and friends). Behaviour is unchanged, except that stopping a server now signals its whole process tree.
