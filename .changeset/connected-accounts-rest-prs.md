---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-git-providers": patch
---

Connected accounts, part 3: opening a pull request (the create_pull_request tool, Work Item PRs, sandbox PRs) no longer needs the `gh` or `az` CLI. CoC calls the GitHub or Azure DevOps REST API with the account connected for that remote. Azure DevOps PRs can now open as drafts and use squash, merge or rebase for auto-complete.
