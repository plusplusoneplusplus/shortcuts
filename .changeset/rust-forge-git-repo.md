---
'@plusplusoneplusplus/coc-native': minor
'@plusplusoneplusplus/forge': major
'@plusplusoneplusplus/coc': patch
'@plusplusoneplusplus/coc-sandboxes': patch
---

Forge's git runner, remote lookup, history loader, worktree and submodule helpers, pull-request git operations and git ops store now run in Rust in coc-native, including the WSL `wsl.exe` routing. Forge no longer exports `execGitAsync`, `readGitBlob`, `GitBlobTooLargeError`, `ReadGitBlobOptions`, `ExecGitOptions`, `runGitViaWsl`, `runGitViaWslBytes`, `loadGitHistory`, `getRemoteUrl`, `detectRemoteUrl`, `computeRemoteHash`, `GitOpsStore` and its job types, `addWorktree`, `removeWorktree`, `updateSubmodules`, `worktreeExecutionPath`, `SUBMODULE_TIMEOUT`, `WORKTREE_TIMEOUT`, `createPullRequestGit`, `pullRequestGit` and their types; import them from `@plusplusoneplusplus/coc-native` (`createPullRequestGit` and `runGitViaWsl*` are gone). The unused `discoverGitRepoRoot`, `STATUS_SHORT`, `STAGE_PREFIX` and `STAGE_LABEL` were removed. `WorkingTreeService`, `GitRangeService` and `GitLogService` stay in forge and call the routed coc-native reads.
