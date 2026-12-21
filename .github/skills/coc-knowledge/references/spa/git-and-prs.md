# Dashboard: Git and Pull Requests

## Git

`features/git/RepoGitTab.tsx` composes the commit list, working changes, branch comparison and details. Its rules are in [features/git](../../../../../packages/coc-dashboard/src/react/features/git/AGENTS.md).

- Actions: stage, commit, sync, branch, cherry-pick (also between servers), reorder, drop, squash and conflict help. Long operations return a job that the UI polls to its end.
- Commit, branch, working-tree and pull request reviews share one file navigator, one Monaco diff and one comment layer. Large or binary files fall back to a simpler view with a reason.
- Editing is possible only on the real working-copy side of a diff.
- The Git view refreshes from server events, focus and manual refresh. It never fetches from the remote on hover or in previews.

Git work runs in the owning server's native code (`coc-native`), through `GitService`.

## Pull requests

GitHub and Azure DevOps sit behind one provider interface (`coc-native/rust/core/src/providers`), served by `PullRequestService`. State is keyed by canonical origin, so all clones of a repo share it. Credentials come from the account resolved for that repo.

- **Chat binding:** a chat owns a pull request only when it ran the command or tool that created it. Mentioning a link is not enough.
- **Banner:** a chat shows its pull requests with checks and merge state. Polling stops when all are merged or closed.
- **Auto-fix:** a monitor wakes the owning chat for CI failures and, when allowed, merge conflicts. Project threads have it on by default.
- **Create:** the `create_pull_request` tool and the UI share one service, which records the binding.

## Worktrees

With `features.gitWorktreeExecution`, a Ralph run can use its own Git worktree. Worktrees and branches are never removed automatically.

## Work items

`WorkItemService` is the only way to change work items. They are keyed by origin, and each can have a plan, comments and one bound chat.

## Comments

Comments on files, diffs, notes, tasks and artifacts share `CommentService` and one card component. Text comments keep surrounding context so that they can find their place after an edit. "Resolve with AI" sends open comments to a chat.
