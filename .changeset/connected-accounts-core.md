---
"@plusplusoneplusplus/coc": patch
---

Connected accounts, part 1 (server): CoC can hold several GitHub and Azure DevOps accounts per host. GitHub accounts sign in with GitHub's device flow (no gh CLI) or a pasted token; Azure DevOps accounts come from the Azure CLI. Each repo picks its account by repo or project choice, owner/organization rule, or host default, and PR status, PR lists and PR queries use that account. Nothing changes until an account is added.
