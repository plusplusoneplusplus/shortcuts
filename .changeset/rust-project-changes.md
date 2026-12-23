---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc-server` can create, change and delete projects itself with `COC_SERVICE_OWNER_PROJECT_SERVICE=server` (off by default). Project files are now saved in one step and under a lock file (`project-files.lock` in the data folder), so two server processes can't lose each other's changes. Updating a project with a negative `sort_order` no longer saves its other fields first.
