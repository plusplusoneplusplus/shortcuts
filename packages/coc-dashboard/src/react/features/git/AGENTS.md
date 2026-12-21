# features/git

The Git tab, commit list, diffs and review windows. Overview: [Git and pull requests](../../../../../../.github/skills/coc-knowledge/references/spa/git-and-prs.md).

- `RepoGitTab.tsx` is a shell. Data, selection, actions and skills live in the hooks under `repoGitTab/`; pure rules live in the model files.
- `GitFileReview` is the shared review for commits and branches, inline and popped out (`layout/popoutGitReview/`). Adapters supply data and never render diffs themselves.
- Key review state and caches by owner, workspace and comparison. Drop superseded replies.
- Keep the raw workspace id (sent to the server) separate from the selection that says which server and chat to use.
- After a rebase, reorder or amend, match the selection by commit identity, not by hash.
- Ask before replacing an edited working-tree diff.
- Pass multi-commit actions in display order. Cherry-pick sends oldest first.
- Reordering is limited to unpushed commits. Dragging a row is a different gesture that attaches it to a chat.
- Viewed state is per session for commits and branches, and saved per head commit for pull requests.

Commit-list source tests list their files in `packages/coc-dashboard/test/helpers/commit-list-source.ts`; add new modules there.
