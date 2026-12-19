---
"@plusplusoneplusplus/coc": patch
---

The project orchestrator now continues a related thread instead of starting a duplicate. Each orchestrator turn starts with a short list of the project's open and recently resolved threads, and its guidance makes reusing a related thread (follow-ups, repeated or reworded asks, consecutive messages on the same topic) the default; it starts a new thread only for clearly unrelated work or when asked.
