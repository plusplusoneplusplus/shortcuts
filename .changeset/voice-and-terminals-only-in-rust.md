---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Voice dictation and the web terminal run only in coc-server, the Rust part of CoC; their code in the Node server is gone. A server started without coc-server says that these parts need it, and `COC_STORE_OWNER_VOICE=node` or `COC_STORE_OWNER_TERMINALS=node` stops the start with a message.
