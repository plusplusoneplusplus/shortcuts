# coc-git-providers

CoC's git hosting provider layer: one provider-neutral API for pull requests and work items, with GitHub and Azure DevOps behind it.

- `src/providers/`: the contract. `IPullRequestsService`, `IWorkItemsService` and the canonical shapes (`PullRequest`, `PullRequestCheck`, `Reviewer`, `PullRequestAutoMerge`, ...). Adapters map native shapes into these; callers never see provider types.
- `src/github/`: `GitHubPullRequestsAdapter` and `GitHubIssuesAdapter` over `GitHubRestApi` (`rest-client.ts`): Octokit's method names, parameters and `{ data }` responses, served by `coc-native`'s Rust `NativeGitHubRestClient`. Mapping, paging loops and cancellation checks stay in the adapters; request shapes, transport and `RequestError` mapping are Rust. `createGitHubPullRequestsAdapter` takes the caller's token. `@octokit/rest` is a dev dependency only: `test/github/native-rest-client.test.ts` runs both clients against a local fixture server and requires identical requests, results and errors.
- `src/ado/`: `azure-devops-node-api`-backed `AdoPullRequestsService` (thin `IGitApi` wrapper) and `AdoPullRequestsAdapter`, work items, `ado-token-resolver.ts` (Azure CLI bearer tokens through `coc-native`'s `MicrosoftTokenProvider`, one provider per data dir) and `ado-identity-resolver.ts` (`connectionData` user id).
- `src/accounts/`: connected-accounts model (`AccountsFile`: accounts, host defaults, owner/org rules, repo/project bindings), `resolveAccount` (repo binding > project binding > owner rule > host-wide rule > host default; `missing` when the chosen login is not signed in, `none` when nothing is configured), GitHub OAuth device flow + `/user` over REST (`github-auth.ts`, injectable fetch, no gh CLI), and Azure CLI account listing (`azure-cli-accounts.ts`). Storage stays in CoC's server.
- `src/provider-factory.ts`: `ProviderFactory` detects GitHub / ADO from a git remote URL, parses owner/repo or org/project/repo, and builds an `IPullRequestsService` from `GitProvidersCredentials` (the `providers` part of `<dataDir>/providers.json`), or from a chosen account's `githubToken` / `adoAccount` (explicit Azure CLI account) when the caller passes one.
- The index re-exports the same names forge used to, including the `Provider*` type aliases (`ProviderPullRequest`, `ProviderPullRequestCheck`, ...).

Rules:
- Workspace imports are limited to `coc-core` and `coc-native` (`test/boundaries.test.ts`); forge is a dev-only dependency for the ADO diff e2e. CoC's server owns routes, caches and config files and passes credentials in.
- CoC's vitest aliases this package to `src/`, so a coc test mocks it with `vi.mock('@plusplusoneplusplus/coc-git-providers', importOriginal => ...)`. Mocking the index does not reach calls made inside the package (e.g. `ProviderFactory` -> `ado-token-resolver`); mock the inner module in this package's own tests instead.
- Tests never touch a real Azure CLI or network: ADO tests stub `IGitApi` / `WebApi` or use `test/ado/mock-ado-server`; GitHub tests stub `GitHubRestApi` or use the loopback fixture server.
- CI builds and tests it in the forge-test job.
