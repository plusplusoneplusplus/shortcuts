---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc-sandboxes": patch
"@plusplusoneplusplus/coc-client": patch
---

Connected accounts, part 4: Git fetch, pull and push from the Git tab, pull request submission, and sandbox clones use the account chosen for the repository (repo, project, owner rule or host default) over HTTPS. The token goes to that one Git process as an HTTP header through environment variables; nothing is written to Git config. SSH remotes and hosts with no connected account keep the machine's own Git credentials. Per-project account choices now take effect for repos that belong to exactly one project. The sandbox status reports `account` sign-ins and no longer runs `gh`.
