# auth

Standalone, unpublished Rust crate providing the `auth` library and CLI. It has no Node dependency or application policy. Build with `cargo build --locked -p auth` from `packages/coc-native/rust/`; library-only consumers set `default-features = false` to drop the CLI.

| Module | Purpose |
|--------|---------|
| `auth::oauth` | Vendor-neutral OAuth: refresh exchange, bounded HTTP transport, advisory-lock coordination |
| `auth::microsoft` | Microsoft OAuth (public, US Gov, China clouds), browser/device sign-in, Azure CLI acquisition |
| `auth::github` | Reads an explicitly selected Copilot CLI or GitHub CLI credential |
| `auth::claude` | Reads, refreshes, and persists Claude Code OAuth credentials |
| `contracts`, `storage` | Shared `Account`, `Token`, `Secret`, `Clock`, `AuthError`; `CredentialStore`, `OsCredentialStore`, `AuthSdkCredentialStore` |

New vendors get their own module on top of `oauth`, not a shared options object.

## Node exports (via `coc-native`)

| Export | Notes |
|--------|-------|
| `MicrosoftTokenProvider` | Long-lived provider; `source: 'oauth'` or `'azure-cli'`, `refresh: 'auto' \| 'never'` |
| `MicrosoftOAuthSignIn` | One-shot `beginBrowser()`/`beginDevice()` then `wait()`; never opens a browser |
| `exchangeMicrosoftRefreshToken` | One-shot refresh exchange; errors expose `status` and allowlisted `rejection` |
| `readGitHubCredential` | One-shot `{token, host, login}` snapshot |
| `acquireClaudeCredential` | One-shot Claude access token; refresh secrets stay native |

Nothing instantiates these automatically. Each call or handle owns its cancellation; timeouts range 100..900,000 ms (default 30,000; sign-in 300,000). Errors are sanitized `AuthError` codes; raw provider messages are discarded. JavaScript token strings cannot be zeroized, so callers must never log or persist them.

## Contracts

**Microsoft.** Construction does no I/O. No inferred sources, client IDs, targets, ambient tokens, or fallbacks. OAuth requires an explicit tenant UUID, a matching verified object ID, and scopes including `openid profile offline_access`. Azure CLI takes either an explicit account/tenant/subscription or `selection: 'active-account'`, which pins the active account on first use and returns `AccountMismatch` if it changes; it never runs `az login` or changes CLI state. Sign-in verifies ID-token signature, issuer, audience, tenant, and object ID; the browser callback binds `127.0.0.1` and accepts only `http://localhost:<port>/`. Token access never starts interactive sign-in.

Lifecycle: a token is usable while `expiresAt > now + margin` (default 60 s). `never` allows the initial noninteractive acquisition but no renewal (`RefreshDisabled`). `invalidate()` clears caches, `deleteCredentials()` deletes the stored OAuth credential (not the server grant), `dispose()` cancels work. Concurrent matching operations share results; cancelling one waiter does not cancel another provider.

**GitHub.** The host resolves the config path (including `COPILOT_HOME`). Lookup: `authTokens[host:login:github].token`, `authTokens[host:login].token`, `copilotTokens[host:login]`. Only an absent or empty file token allows OS lookup (Windows Credential Manager or macOS Keychain service `copilot-cli`); Linux is file-only. `gh auth token --hostname --user` runs with token env vars removed. 10 s deadline, 16 KiB output cap. No login, refresh, or persistence.

**Claude.** Sources in order: an explicit credentials file (exclusive when set, e.g. `$CLAUDE_CREDENTIALS_FILE`), `~/.claude/.credentials.json`, then macOS Keychain `Claude Code-credentials` via `/usr/bin/security`. `acquire_token` pins the source, takes its advisory lock, re-reads, and refreshes only if still within the 5-minute margin (or `force_refresh`). Rotated tokens are saved to the same source before being returned; Keychain failures never redirect to a file, sibling JSON keys survive, and an external token replacement returns `AccountMismatch`. A failed save never returns the rotated token. External writers such as the Claude CLI do not share the lock.

**Storage.** `AuthSdkCredentialStore` enforces `auth-sdk:v1:<64 hex>` keys over OS stores (Windows Credential Manager, macOS Keychain, Linux Secret Service). No plaintext fallback; locked or denied stores fail without prompting. Callers supply a private local coordination directory (Unix mode excludes group/other; Windows needs a private ACL) and must use one stable spelling across processes. OS credential transactions in progress are non-preemptible, so disposal waits for them.

Registrations, consent, and per-resource access (Graph, Teams MCP, IC3, ADO, Kusto) are the caller's responsibility.

## CLI

```sh
cargo install --locked --path auth                    # from packages/coc-native/rust/
auth microsoft login                                  # runs az login
auth microsoft token --resource https://graph.microsoft.com
```

`token` (alias `get-access-token`) uses the active Azure CLI account with `auto` refresh; omit `--resource` for Azure Resource Manager. Source-specific forms:

```sh
auth --show-secrets microsoft sign-in device \
  --namespace <ns> --authority https://login.microsoftonline.com/<tenant-id> \
  --client-id <client-id> --scope openid --scope profile --scope offline_access \
  --scope <resource-scope> --target <target> --coordination-directory <private-dir>

auth microsoft token oauth <same OAuth flags> --account-id <object-id> --refresh auto
auth microsoft token azure-cli --namespace <ns> --account-id <cli-user> \
  --tenant-id <tenant-id> --subscription <sub-id> --resource <resource> --refresh never
```

Replace `device` with `browser` for a PKCE URL. Output is JSON Lines with secrets masked to the first and last eight characters (fully masked at 16 or fewer, and in URL queries). `--show-secrets` prints full values, which sign-in needs for usable URLs and codes; treat that output as secret. Other flags: `--force-refresh` (rejected with `never`), `--expiry-margin-seconds` (0-3600), `--timeout-ms`.

The binary is not shipped in the npm package or desktop installer.

## Tests

```sh
cargo test --locked -p auth
cargo test --locked -p auth --no-default-features
cargo test --locked -p coc-native --features napi/dyn-symbols auth::
npm run test:run -w packages/coc-native -- test/auth.test.ts test/github-auth.test.ts test/oauth-refresh.test.ts test/claude-auth.test.ts
```

Tests use fake clocks, synthetic OAuth/JWKS, fake CLIs, and isolated stores. The ignored `isolated_os_store_fixture` and `isolated_macos_cli_keychain_fixture` tests touch real OS stores and run explicitly in CI.
