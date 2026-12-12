---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/forge": minor
---

Move the GitHub / Azure DevOps provider layer into its own package, `@plusplusoneplusplus/coc-git-providers`.

- The provider-neutral pull request and work item interfaces, the GitHub and Azure DevOps adapters, the ADO token and identity resolvers, and `ProviderFactory` (from coc's server) now live in `packages/coc-git-providers`.
- Forge no longer exports them and drops its `@octokit/rest` and `azure-devops-node-api` dependencies. Its PR diff provider takes a structural `PullRequestDiffService` (`getDiff()`).
- CoC imports the package directly. No behavior change.
