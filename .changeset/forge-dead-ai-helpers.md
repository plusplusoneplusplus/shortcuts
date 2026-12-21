---
'@plusplusoneplusplus/forge': major
---

Removed unused AI helpers with no callers: the CLI command builders (`buildCliCommand`, `escapeShellArg`, prompt file delivery), program checks (`checkProgramExists`, `parseCopilotOutput`), `usesTemplateVariables`, `getAvailableVariables`, `substitutePromptVariables` (now internal to `buildPromptFromContext`), `serializeCommand(s)`, `AICommandsConfig` and `InteractiveToolType`.
