---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc-server` can list the repos a connected GitHub or Azure DevOps account reaches (`ListRemoteRepos`) itself, with `COC_SERVICE_OWNER_PROJECT_SERVICE=server` (off by default). A listing for a named Azure DevOps account whose Azure CLI details are missing is now refused, where Node used the CLI's active account.
