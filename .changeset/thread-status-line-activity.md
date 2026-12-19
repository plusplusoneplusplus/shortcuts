---
"@plusplusoneplusplus/coc": patch
---

Thread rows show what a long-running thread is doing even when the model reports no intent or to-do (common with GPT models on Copilot): the latest tool call becomes the status line, such as "Running: native build" or "Reading index.ts". The reply preview now uses only finished messages: never a half-streamed sentence, never narration that just repeats the next tool call's description, and it keeps the previous answer until the new request has said something. Status lines are cleared when a turn ends.
