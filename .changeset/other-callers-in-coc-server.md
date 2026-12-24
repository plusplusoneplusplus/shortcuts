---
"@plusplusoneplusplus/coc-native": patch
---

When coc-server checks the phones (`COC_STORE_OWNER_PHONE_PORTS=server`), it also answers phones and other computers itself instead of passing them to Node, with the same refusals. Off by default.
