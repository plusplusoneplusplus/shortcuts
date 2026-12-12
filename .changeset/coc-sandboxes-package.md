---
"@plusplusoneplusplus/coc": patch
---

Move the sandbox core into its own package, `@plusplusoneplusplus/coc-sandboxes`.

- `SandboxManager` (repo URL parsing, shared clone cache, worktrees, quotas, disk checks, idle sweep) now lives in `packages/coc-sandboxes` and knows nothing about chats. CoC's `SandboxService` is a thin host on top: hidden workspace, chat lists, hosting switch, pull requests, Apply to my folders.
- Branch naming and base-ref checks are shared with Work Item / Ralph worktrees from the package.
- No behavior change; records and folders are unchanged.
