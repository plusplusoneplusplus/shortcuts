---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

The live server log, pull request watches (CI auto-fix) and MCP sign-ins run only in coc-server, the Rust part of CoC; their code in the Node server is gone. A server started without coc-server says that these parts need it. Stored pull request watches are kept and go on once coc-server runs. `COC_STORE_OWNER_LOGS=node`, `COC_STORE_OWNER_PR_WATCHES=node` and `COC_STORE_OWNER_MCP_SIGN_INS=node` stop the start with a message.
