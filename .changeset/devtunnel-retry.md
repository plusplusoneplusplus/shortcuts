---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

A Dev Tunnel remote server that goes away (for example because it restarted) is now connected again by itself: CoC retries after 2 s, doubling the wait up to 5 minutes, in both the Node server and coc-server. It stops retrying only when retrying can't help (devtunnel CLI missing or signed out, tunnel gone or not yours), and Reconnect still retries at once.
