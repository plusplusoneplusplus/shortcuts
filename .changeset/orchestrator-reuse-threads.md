---
"@plusplusoneplusplus/coc": patch
---

The project orchestrator now continues a related thread instead of starting a duplicate. Each orchestrator turn starts with a short list of the project's open and recently resolved threads, and it reuses the relevant thread (follow-ups, repeated or reworded asks, consecutive messages on the same task) and starts a new one when none is relevant or when asked.
