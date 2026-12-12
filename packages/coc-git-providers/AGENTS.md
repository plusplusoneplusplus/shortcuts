# coc-git-providers

CoC's git hosting provider layer: one provider-neutral API for pull requests and work items, with GitHub and Azure DevOps behind it.

- `src/providers/`: the contract. `IPullRequestsService`, `IWorkItemsService` and the canonical shapes (`PullRequest`, `PullRequestCheck`, `Reviewer`, `PullRequestAutoMerge`, ...). Adapters map native shapes into these; callers never see provider types.
- `src/github/`: Octokit-backed `GitHubPullRequestsAdapter` and `GitHubIssuesAdapter`; `createGitHubPullRequestsAdapter` hides Octokit.
- `src/ado/`: `azure-devops-node-api`-backed `AdoPullRequestsService` (thin `IGitApi` wrapper) and `AdoPullRequestsAdapter`, work items, `ado-token-resolver.ts` (Azure CLI bearer tokens through `coc-native`'s `MicrosoftTokenProvider`, one provider per data dir) and `ado-identity-resolver.ts` (`connectionData` user id).
- `src/provider-factory.ts`: `ProviderFactory` detects GitHub / ADO from a git remote URL, parses owner/repo or org/project/repo, and builds an `IPullRequestsService` from `GitProvidersCredentials` (the `providers` part of `<dataDir>/providers.json`).
- The index re-exports the same names forge used to, including the `Provider*` type aliases (`ProviderPullRequest`, `ProviderPullRequestCheck`, ...).

Rules:
- Workspace imports are limited to `coc-core` and `coc-native` (`test/boundaries.test.ts`); forge is a dev-only dependency for the ADO diff e2e. CoC's server owns routes, caches and config files and passes credentials in.
- CoC's vitest aliases this package to `src/`, so a coc test mocks it with `vi.mock('@plusplusoneplusplus/coc-git-providers', importOriginal => ...)`. Mocking the index does not reach calls made inside the package (e.g. `ProviderFactory` -> `ado-token-resolver`); mock the inner module in this package's own tests instead.
- Tests never touch a real Azure CLI or network: ADO tests stub `IGitApi` / `WebApi` or use `test/ado/mock-ado-server`.
- CI builds and tests it in the forge-test job.
