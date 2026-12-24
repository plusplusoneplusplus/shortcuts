---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A chat keeps the reasoning effort chosen for it: a message that names no effort, such as a thread's result or a scheduled message, runs at the chat's own instead of the model's default. It ends when a message changes the model or provider, and a default is no longer recorded as the chat's choice.

A Copilot chat on Auto, or a Codex chat without a chosen model, no longer fails on its first message when an effort is chosen: the effort is left out.
