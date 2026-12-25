---
"@plusplusoneplusplus/coc-api": minor
"@plusplusoneplusplus/coc-native": minor
---

A project's settings can be exported to a JSON file and imported into a new or an existing project (`ProjectService.ExportProject` and `ImportProject`, answered by coc-server). The file's schema is the Protocol Buffers message `coc.v1.ProjectConfig`, with a JSON Schema generated as `schema/project-config.v1.json`. An import can be previewed first. Chats, files, sign-ins and secret values are never in the file.
