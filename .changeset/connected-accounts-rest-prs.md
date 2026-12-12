---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-git-providers": patch
---

Connected accounts, part 3: opening a pull request (the create_pull_request tool, Work Item PRs, sandbox PRs) no longer needs the `gh` or `az` CLI. CoC calls the GitHub or Azure DevOps REST API with the account connected for that remote. Azure DevOps PRs can now open as drafts and use squash, merge or rebase for auto-complete.

CI auto-fix reads failed GitHub Actions job logs through the REST API, and the PR file viewer's fallback reads file content through the GitHub or Azure DevOps API, both with the connected account, so neither needs `gh` or `az` any more.

GitHub work item sync and repo-event schedules use the connected account for the repo instead of `gh`'s sign-in; `workItems.sync.github.login` is now optional and names a connected account.

Settings > Accounts can import the accounts the GitHub CLI is signed in to ("Import from GitHub CLI"): each token is copied once, checked against GitHub and stored with the other connected accounts; CoC never runs `gh` afterwards.
