# coc-sandboxes

CoC's sandbox manager: turns repo URLs into a sandbox (one worktree per repo) from a shared clone cache, and owns that cache, quotas, disk checks and idle cleanup. Every CoC server, local or remote, uses the same manager.

- `src/manager.ts`: `SandboxManager` (`acquire`, `get`, `list`, `save`, `release`, `restore`, `sweepIdle`, `recover`, `capabilities`, `isDirty`, `hasCommits`, `git`). `acquire` dedupes by `requestId` (24 h) and prepares at most `maxPreparing` (2) at once; every Git write to one clone goes through `withCloneLock`. `release({park})` snapshot-commits and parks a sandbox holding work (branch kept, folder gone); parked ones take no slot and expire after `parkDays` (30). The sweep also drops clones unused for `cacheDays` (30). `status(enabled)` reports capacity, per-repo usage, disk, the clone cache and `GitCredentialSource.check` per host. A `GitCredentialSource.headerFor(host, repoUrl)` header goes to clone/fetch over https only, through `GIT_CONFIG_*` env vars; a `headerFor` that throws fails the clone (no fallback to other credentials). Layout under `<location>`: `repos/<host>/<path>.git` bare clones, `<id>/<repo>/` worktrees on `coc/<slug>-<8hex>`.
- Ports the host fills in: `SandboxRecordStore` (records by id; removed ones stay as `removed`), `SandboxActivity` (`isBusy`, `lastActivity`, `isResolved`) the `onPrepared` / `onRemoved` hooks, and an optional `GitCredentialSource` (CoC's is `sandbox-git-credentials.ts`: the connected account the accounts resolver picks for the repo URL, else the active Azure CLI bearer for Azure DevOps, else the machine's Git credentials).
- `src/repo-url.ts`: only network URLs (`https`, `http`, `ssh`, scp-style); local paths, `file://` and `ext::` are refused.
- `src/location.ts`: `sandboxes.location` resolution. `src/refs.ts`: branch names and base-ref checks, shared with CoC's Work Item / Ralph worktrees.

Rules:
- No chat, queue, process store or pull request code here. CoC's `packages/coc/src/server/sandboxes/sandbox-service.ts` is the host layer: hidden workspace `sandbox-<id>`, chat lists, the hosting switch, PRs, Apply to my folders and the routes.
- Workspace imports are limited to `forge` (Git helpers) and `coc-client` (types).
- Tests use real Git with local bare repos behind test URLs (the Git runner maps the URL to the path); no network.
- CoC's vitest aliases this package to `src/`; CI builds and tests it in the forge-test job.
