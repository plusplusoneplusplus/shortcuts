---
"@plusplusoneplusplus/coc-agent-sdk": patch
---

Stopping a Copilot chat now also ends the shell command it was running (a `sleep`, build or dev server kept running after Stop, since Copilot runs shells inside its shared runtime). Only that chat's shells are ended.
