---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_PHONE_PORTS=server` (off by default), coc-server opens the ports phones come in through (Tailscale, SSH pairing and Dev Tunnel) and checks every phone's request itself, by the same rules as before.
