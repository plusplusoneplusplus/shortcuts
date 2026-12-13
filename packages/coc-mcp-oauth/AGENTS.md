# coc-mcp-oauth

MCP server OAuth tokens for CoC. Agent runtimes (Copilot SDK, Claude Code, Codex) run discovery and the browser flow themselves and store tokens in their own format. This package reads and maintains those stores behind one interface. It never starts a sign-in.

- `src/types.ts`: `McpOAuthTokenStore` (status, still-valid access token, clear, optional `maintain`), `McpServerAuthStatus`/`McpServerAuthInfo`, `MaintenancePassResult`, pending-prompt types.
- Token storage runs in Rust (`coc-native` `loadNativeMcpOAuth()`, `rust/core/src/mcp_oauth/`): file/Keychain/keyring reads, status, the 10 s secret cache and `clear`. The wrappers here resolve Node defaults (home dir, environment, `path.join`, `process.platform`) and keep the public API. Flows and refresh stay in TypeScript.
- `src/copilot/`: the Copilot SDK cache at `~/.copilot/mcp-oauth-config/` (`<hash>.json` metadata + `<hash>.tokens.json`). `token-cache.ts` reads/clears natively; `refresher.ts` dedups per `serverUrl` and refreshes AAD tokens near expiry through `coc-native`'s `exchangeMicrosoftRefreshToken`; `store.ts` wraps both as a `McpOAuthTokenStore`.
- `src/claude/store.ts`, `src/codex/store.ts`: read-only stores for Claude Code (`mcpOAuth` in `.credentials.json`, macOS Keychain first) and Codex (OS keyring first on macOS/Linux, then `$CODEX_HOME/.credentials.json`). Both CLIs refresh their own tokens; `clear` edits the file only. Keys come from `mcpServerStoreKey` in `src/shared.ts`, so callers pass the server's `{ name, headers }`.
- `src/os-secret.ts`: native Keychain (`/usr/bin/security`) / Secret Service (D-Bus, `service` + `username` attributes) reads; Windows reads nothing; failures return undefined. Stores cache lookups 10 s in Rust and forget them on `clear`. An injected `readSecret` is called from Rust; its exceptions propagate.
- `src/manager.ts`: `McpOauthManager`, the in-memory registry of pending sign-in prompts with TTL.

Rules:
- Workspace imports are limited to `coc-core` and `coc-native` (`test/boundaries.test.ts`). Server, SDK and connector specifics are injected, e.g. the native Teams URLs arrive as `skipServerUrls`.
- Tests use temp home directories; never touch the real `~/.copilot`, `~/.claude`, `~/.codex` or OS keychain (inject `readSecret`).
- CoC's vitest aliases this package to `src/`; CI builds and tests it in the forge-test job.
