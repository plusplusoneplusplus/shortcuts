# Notes sync

Syncs My Work notes (`~/.coc/repos/my_work/notes/`) with a Git mirror under `~/.coc/sync/`. The wrong order can delete remote notes or record a push that never landed, so keep these rules:

- Check for a baseline before copying local files into the mirror.
- Mirror deletions only when a baseline exists. The first reconcile deletes nothing on either side.
- Reconcile pushes a backup tag and the merged tree before it writes the baseline marker. A failed push leaves no marker.
- A steady tick records a baseline only after its push lands.
- A push failure is `pushPending`, not `lastError`.
- A note written during a tick survives the copy back.
- Conflicts come from Git's unmerged index, not from command output. Resolution tries AI, then a simple merge, then keeps the remote.
- All Git commands go through `sync-git.ts`, which runs them through `coc-native`'s `runSyncGit`.
- The reconcile decisions, both markers, the tree reads, the merge write-back, the conflict texts and the git commands are native (`coc-native/src/notes-sync.ts`). This folder keeps the tick order, the lock, the AI calls, logging and the mirror copy's I/O.

Tests, from `packages/coc`: `npx vitest run test/server/sync-`. The native kernels' tests live in `packages/coc-native` (`test/sync-reconcile*.test.ts`, `rust/core/tests/sync_reconcile.rs`).
