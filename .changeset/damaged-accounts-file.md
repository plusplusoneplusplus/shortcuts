---
"@plusplusoneplusplus/coc": patch
---

A damaged `accounts.json` is now an error that says what to do. Before, CoC read it as "no connected accounts": Git silently used the machine's own sign-in, and the next account change overwrote every saved account.
