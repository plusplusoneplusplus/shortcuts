# coc-mcp-oauth

MCP server OAuth tokens for CoC. Agent runtimes (Copilot SDK today; Claude Code and Codex next) run discovery and the browser flow themselves and store tokens in their own format. This package reads and maintains those stores behind one interface. It never starts a sign-in.

- `src/types.ts`: `McpOAuthTokenStore` (status, still-valid access token, clear, optional `maintain`), `McpServerAuthStatus`/`McpServerAuthInfo`, `MaintenancePassResult`, pending-prompt types.
- `src/copilot/`: the Copilot SDK cache at `~/.copilot/mcp-oauth-config/` (`<hash>.json` metadata + `<hash>.tokens.json`). `token-cache.ts` reads/clears; `refresher.ts` dedups per `serverUrl` and refreshes AAD tokens near expiry through `coc-native`'s `exchangeMicrosoftRefreshToken`; `store.ts` wraps both as a `McpOAuthTokenStore`.
- `src/manager.ts`: `McpOauthManager`, the in-memory registry of pending sign-in prompts with TTL.

Rules:
- Workspace imports are limited to `coc-core` and `coc-native` (`test/boundaries.test.ts`). Server, SDK and connector specifics are injected, e.g. the native Teams URLs arrive as `skipServerUrls`.
- Tests use temp home directories; never touch the real `~/.copilot`.
- CoC's vitest aliases this package to `src/`; CI builds and tests it in the forge-test job.
