---
"@plusplusoneplusplus/coc": patch
---

Project threads keep going on large tasks: after opening a slice's PR they start the next slice instead of stopping, until the done criteria you set are met, and a short machine or long session is no longer a reason to stop. When a thread reports partial progress, the project chat sends it the next step itself instead of only telling you the rule isn't met yet. Thread results no longer repeat what's done or left.
