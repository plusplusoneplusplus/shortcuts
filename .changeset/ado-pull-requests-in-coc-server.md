---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server reads and opens Azure DevOps pull requests, and lists Azure DevOps repos, also when no account is connected for the repo: it uses the Azure CLI's active account itself, as CoC's Node server does, and says so when there is none. Before, it left those to the Node server.
