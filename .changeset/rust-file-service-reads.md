---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

`coc-server` can list and read repo files and list folders for the repo picker itself, with `COC_SERVICE_OWNER_FILE_SERVICE=server` (default `node`). It refuses the same paths as the Node server; other file roots and previews still go to Node.
