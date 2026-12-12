---
"@plusplusoneplusplus/coc": patch
---

Azure DevOps PR status loads as fast as GitHub's: the ADO token is reused instead of running the Azure CLI on every request, clients and identity lookups are reused, reviewers and checks come from fewer calls, the server shares in-flight PR reads and serves cached data while refreshing, and the composer shows the last loaded PR banner at once.
