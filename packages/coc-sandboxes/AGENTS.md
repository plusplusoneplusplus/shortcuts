# coc-sandboxes

Turns repo URLs into a sandbox: one Git worktree per repo, from a shared clone cache. It owns that cache, quotas, disk checks, prewarmed spares and cleanup. `SandboxManager` in `src/manager.ts` is the entry point.

Chats, queues and pull requests do not belong here. CoC's host layer is `packages/coc/src/server/sandboxes/sandbox-service.ts`, which connects through ports for records, activity, credentials and lifecycle hooks.

## Rules

- **Never lose work.** Uncommitted changes, commits on no remote, or an unmerged branch count as work. Releasing such a sandbox parks it: work is committed, the branch is kept and the folder is removed. If Git cannot tell, refuse to clean up.
- Cleanup moves the whole folder to `.trash` first, then deletes. A failed move stops the cleanup.
- Serialize Git writes per shared clone, and lifecycle changes per sandbox. Creating, restoring and releasing can safely be repeated.
- Save a sandbox as ready only after every checkout and host hook has finished.
- Accept only network repo URLs. Refuse local paths, `file://` and `ext::`.
- Credentials come from the host for each repo URL and are never written into the clone.
- Capacity, naming, URL and release rules live in `coc-native`. Keep the TypeScript capacity rules used in tests in step with it.
- Import only `forge`, `coc-shared` types and `coc-native`.

Tests use real Git against local bare repos with no network: `npm run test:run -w packages/coc-sandboxes`.
