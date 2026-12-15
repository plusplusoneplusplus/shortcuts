---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-git-providers": patch
"@plusplusoneplusplus/coc-shared": patch
---

`create_pull_request` no longer reports auto-merge as on when GitHub refused it. GitHub sends most GraphQL refusals as HTTP 200 with an `errors` list, and the adapter ignored them. Every GitHub adapter GraphQL call now goes through one helper that throws GitHub's own message. After a refusal that can pass shortly after a PR opens (clean or not-yet-computed merge state, or a 5xx), the tool retries three times over about 12 seconds, then reads the PR back: `autoMerge.enabled` is true only when GitHub shows auto-merge on. Otherwise `autoMerge.warning` and `autoMerge.reason` say why, with an explicit message when GitHub refuses because the PR is already clean. The chat's PR card shows that reason while the PR is open without auto-merge, and the PR auto-merge toggle now answers a refusal with 409 and GitHub's text.
