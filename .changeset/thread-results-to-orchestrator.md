---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-client": patch
"@plusplusoneplusplus/coc-dashboard": patch
---

Project threads report back. A sandbox thread a chat starts (usually the project's orchestrator) now hands each finished run back to that chat: its outcome, final reply, pull requests and a link to the thread, shown as a "Result from ‹thread›" row, so the orchestrator can tell you what happened. This works for sandboxes on this computer and on remote servers, survives restarts, and never reports the same run twice. Cancelled runs, and orchestrators you stopped, get a short notice instead of a new turn.
