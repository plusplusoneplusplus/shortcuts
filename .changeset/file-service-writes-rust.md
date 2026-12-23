---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

With `COC_SERVICE_OWNER_FILE_SERVICE=server`, coc-server also answers FileService's repo file writes (`CreateFile`, `UpdateFile`, `DeleteFile`, `ReplaceText`), text search, and the notes roots (`ListRoots`; `CreateRoot` and `DeleteRoot` when it owns the settings files). Node re-walks a repo's file index when coc-server tells it the files changed. A failed question to Node about a repo's folder is now an error instead of Node answering the file read.
