---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-connector": minor
"@plusplusoneplusplus/coc-client": minor
"@plusplusoneplusplus/forge": minor
---

Delete the server code for the Sentinel To-do ledger and its dependency tracking: the `sentinel_todos` tool, the `/api/workspaces/:id/sentinel-todos` routes, `send_to_conversation`'s `todoItemId`, the bundled `todo` skill, and the Teams/WhatsApp `list todos` command (that text is now ordinary chat). Existing to-do tables stay in the database untouched; clearing server data still wipes them.
