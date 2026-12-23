---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

More of the server's git helpers now run in coc-native: the `query_pull_request` tool's argument and cursor checks, provider error mapping and result mapping; how pull request creation tells GitHub from Azure DevOps remotes, spots refused credentials and reports auto-merge failures; patch-transfer provenance metadata; the commit-reorder prompt; and the per-repo auto-pull state file. Behaviour is unchanged.
