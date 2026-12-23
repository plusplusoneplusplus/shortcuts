---
"@plusplusoneplusplus/coc": patch
---

The Node server removes `COC_FRONT_HOST` and `COC_FRONT_PORT` from its environment once read, so agents' shells no longer see them.
