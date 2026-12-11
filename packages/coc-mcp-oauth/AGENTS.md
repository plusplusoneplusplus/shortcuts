# coc-mcp-oauth

MCP server OAuth tokens for CoC. Agent runtimes (Copilot SDK, Claude Code, Codex) run discovery and the browser flow themselves and store tokens in their own format. This package reads and maintains those stores behind one interface. It never starts a sign-in.

- `src/types.ts`: `McpOAuthTokenStore` (status, still-valid access token, clear, optional `maintain`), `McpServerAuthStatus`/`McpServerAuthInfo`, `MaintenancePassResult`, pending-prompt types.
- `src/copilot/`: the Copilot SDK cache at `~/.copilot/mcp-oauth-config/` (`<hash>.json` metadata + `<hash>.tokens.json`). `token-cache.ts` reads/clears; `refresher.ts` dedups per `serverUrl` and refreshes AAD tokens near expiry through `coc-native`'s `exchangeMicrosoftRefreshToken`; `store.ts` wraps both as a `McpOAuthTokenStore`.
- `src/claude/store.ts`, `src/codex/store.ts`: read-only stores for Claude Code (`mcpOAuth` in `.credentials.json`, macOS Keychain first) and Codex (OS keyring first on macOS/Linux, then `$CODEX_HOME/.credentials.json`). Both CLIs refresh their own tokens; `clear` edits the file only. Keys come from `mcpServerStoreKey` in `src/shared.ts`, so callers pass the server's `{ name, headers }`.
- `src/os-secret.ts`, `src/secret-cache.ts`: Keychain/Secret Service reads through `security` / `secret-tool`, cached 10 s; failures return undefined.
- `src/manager.ts`: `McpOauthManager`, the in-memory registry of pending sign-in prompts with TTL.

Rules:
- Workspace imports are limited to `coc-core` and `coc-native` (`test/boundaries.test.ts`). Server, SDK and connector specifics are injected, e.g. the native Teams URLs arrive as `skipServerUrls`.
- Tests use temp home directories; never touch the real `~/.copilot`, `~/.claude`, `~/.codex` or OS keychain (inject `readSecret`).
- CoC's vitest aliases this package to `src/`; CI builds and tests it in the forge-test job.
