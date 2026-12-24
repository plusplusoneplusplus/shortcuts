---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_MCP_SIGN_INS=server`, starting a sign-in no longer fails now and then with "returned no authorization URL": an answer of the Copilot CLI can't overtake the event before it any more.
