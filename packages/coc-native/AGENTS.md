# coc-native

Rust/N-API capabilities for the CoC server. Two binaries: the main addon (`rust/`) and the SDK addon (`sdks/addon/`: auth, Teams, WhatsApp; it also links `sdks/connector/`, the WhatsApp bot crate `coc-connector` exposed as `NativeWhatsAppBot`, wrapped by `src/whatsapp-bot.ts`). One module per capability on both sides. A missing, unloadable, or too-old binary is a hard `NativeAddonLoadError` naming the expected triple, every path tried, and the fix. No environment variable disables the addon. `COC_NATIVE_PATH` only selects which binary. `*Status()` accessors never throw.

## Layout

- `rust/api/` — `coc-api`, prost types for the `coc.v1` protos in `packages/coc-api/proto`, generated at build time (protox, no `protoc`). Messages only. `tests/wire.rs` checks wire bytes against the TS gen (`tests/fixtures/generate-golden.cjs`).
- `rust/api-core/` — `coc-api-core`, the Connect API's decision logic as pure functions proved with [Verus](https://github.com/verus-lang/verus) (`verus!` blocks: `requires`/`ensures`, proof lemmas). No IO, no async, no other dependencies, so the verifier can read the whole crate. A plain cargo build erases the proofs; `.github/workflows/verus.yml` runs `verus src/lib.rs --crate-type=lib` with the Verus release whose date matches the `vstd` pin (bump both together). The napi module `api_core.rs` maps id strings to `u64` keys and back. Every new function states its guarantees in `ensures`; a change that breaks a proof fails that job. Today: project order moves (`ProjectService.UpdateProject`); chat follow-up routing (steer, buffer or new turn in `ProcessMessageDeliveryService`) and the buffered-message drain pick (`queue-executor-bridge.ts`) in `chat_delivery.rs`; the `EventService.Watch` changes subscription's pending scopes and changed topics (`watchChanges` gets coc-native's cursor) and feed-driven Watch pacing (`WatchReads`) in `change_feed.rs`; sandbox admission (server and per-repo caps), the preparation semaphore and the disk reserve check in `sandbox_capacity.rs` (`nativeSandboxCapacityRules`, passed to coc-sandboxes' `SandboxManager` as `capacity`); offset page tokens (empty or 1-15 digits, anything else is a bad token), page sizes, page windows, store-paged next tokens and update-mask verdicts in `paging.rs` and `field_mask.rs` (coc's `server/rpc/paging.ts`: `offsetOf`, `slicePage`, `continuePage`, `checkUpdateMask`); which queued item runs next and which same-conversation task a newly admitted one waits for in `queue_pick.rs`, where a task joins the queue (priority order, barriers, session and exclusive-work rules) in `queue_insert.rs`, and the cooldown between tasks plus timed queue/autopilot pauses and task freezes in `queue_timers.rs` over whole epoch ms (core's `whole_ms`: a non-finite or negative time holds nothing and never expires) (core's `queue_scheduler::pick_next` and `plan_process_admission` turn entries into its facts and keys; core depends on coc-api-core); the queue history (core's `queue_state/history.rs`) adds, trims and looks up by id through `queue_history.rs`: the new task first, only the oldest trimmed, nothing lost, never over a cap of `n`, lookups find the newest entry per id; path containment in `path_contain.rs`: the lexical fold of `.`/`..` and the root-prefix check behind repo files' `resolve_in_root` and every Notes containment check (`normalize_lexically`, `is_same_or_within_directory`, `contained_path` in core `notes_fs/path_safety.rs`; components keyed by `std::path::Component` equality, or Notes' `comparison_segment`), so an accepted path is the root followed only by plain names; chat status in `chat_status.rs`: what a chat a restart left running or cancelling becomes and whether it resumes (`chatRestartRecovery`, used by coc's `sweepOrphanedRunningProcesses`), and the store's status write guard (core `store/process.rs` never writes `cancelling` over a finished chat, so a Stop racing a finished turn can't leave it working); the coc-api mock server takes all of these from here when the addon loads (`nativeMockCore` in its `server.ts`); the browser keeps coc-api's `project-order.ts`.
- `rust/base/` — `coc-base`, the Rust counterpart of `coc-core`: pino-format `tracing` layer, `ErrorCode`/`CocError`, `CancellationToken`, data-dir and path-string helpers, WSL/Windows workspace contexts and directory containment (`workspace.rs`), and async `exec`/`exec_file` (`exec.rs`). Rust reads the platform, environment and default-distro cache itself. The optional `napi` feature exposes the error codes as string enums; `scripts/base-types.mjs` generates native API forwarding and coc-core's error constants. Server callers use coc-native's generated path/workspace functions; the browser uses `coc-shared/path-utils`. Logger, error classes, cancellation and Node execution transport stay in TS. Path-string N-API marshalling preserves UTF-16 code units. Parity goldens live in `base/tests/fixtures/workspace`. Log-line goldens are checked against pino 9; keep them byte-identical. See its README.
- `rust/core/` — `coc-native-core`. N-API types are behind the `napi` feature. Unit tests live in `tests/`.
- `rust/napi/` — thin `cdylib`, one `src/<capability>.rs`. Filesystem work returns an `AsyncTask` on libuv.
- `rust/lsp/` — `coc-symbols-lsp`, stdio, no Node. CoC uses the same `/ws/language-server` transport as clangd.
- `rust/server/` — `coc-server`, the Rust front of the CoC server (see [Rust front](#rust-front)). No N-API, no `coc-native-core`.
- `src/browser/` — Node-only helper transport and binary loaders, exported as `@plusplusoneplusplus/coc-native/browser`; host error factories and operation policies keep it independent of Electron and CoC routing.
- `sdks/` — git submodules [auth-sdk](https://github.com/plusplusoneplusplus/auth-sdk) and [messaging-sdk](https://github.com/plusplusoneplusplus/messaging-sdk), plus `sdks/addon/`. Each SDK repo owns its crates, its N-API bindings and TypeScript wrapper (`node/`, crates `auth-node` and `messaging-node`) and their tests. `sdks/addon/` is its own Cargo workspace: a `cdylib` that links both bindings crates into `coc-native-sdks.<triple>.node`; its `[patch]` makes the teams crate's git dependency on auth-sdk resolve to the submodule, so one `auth` is linked. `src/sdks.ts` hands that binary to both wrappers (`configureNativeAddon`) and re-exports their APIs. `npm run build:native` builds both addons; `build:native:core` and `build:native:sdks` build one each, and CI caches them separately. Change an SDK or its bindings with a PR in its repo, then bump the submodule here.
- `messaging-connector` — Node-free common messaging contract and generated DTOs. messaging-sdk's `node/src/messaging.ts` supplies host lifecycle/deadline plumbing and lazy image wrappers; normalized inbound fields and failure evidence derive from generated DTOs. Messaging errors expose safe codes, delivery certainty, and explicit retry evidence; unknown delivery discards retry permission and retry delay. Request errors and observer events carry only the neutral failure DTO; host `onError` receives `MessagingError`. Rejected observers are contained without recursive error reporting, and revoked generations suppress late callback failures. Inbound metadata uses typed provider projections; WhatsApp preserves chat, participant, sender, and own-message evidence without passing SDK objects, URLs, or media keys. The Teams glue in `src/teams/` consumes these types.
- `whatsapp` — standalone provider with a `MessagingConnector` adapter, exposed through `NativeMessagingConnector`. The TypeScript WhatsApp facade provides `listGroups()` and `createGroup(name)` through `listTargets()` and `resolveTarget(name)`; group creation is a write with request-scoped cancellation and unknown-outcome retry suppression. `getMirrorAccountKey()` projects the opaque paired-account hash through the shared contract and facade; missing identity fails closed, and stop/disposal revoke access synchronously.
- `sdks/skiff/` — git submodule [skiff](https://github.com/plusplusoneplusplus/skiff), the `skiff` browser helper, with its own lockfile and CI (not in the `rust/` workspace; the build scripts build it into `rust/target`). Change it with a PR in its repo, then bump the submodule here. `src/windows/`, `src/macos/`, and `src/linux/` select the backend at compile time. Linux reports unavailable until WebKitGTK is implemented. The library exposes engine-neutral framing, cookie DTOs, history and download lifecycle. Disable default features for library-only use. Build scripts package `skiff.<triple>[.exe]`; CoC environment overrides stay in the Node loaders.
- `src/loader.ts` checks that the module loaded, not which exports it has. `src/<capability>.ts` is the type guard and `loadNative<X>()`. `src/native-bindings.ts` is generated. Do not edit it.
- Adding a capability means `rust/core/src/<name>/`, `rust/napi/src/<name>.rs` registered in `lib.rs`, and `src/<name>.ts` re-exported from `src/index.ts`.

## Generated types

`rust/core/src/sandbox_cache.rs` owns sandbox shared-clone repo keys, clone slugs, cache discovery, and size measurement. Filesystem scans run on a worker; missing roots are empty and other read errors surface. `rust/core/src/sandbox_quota.rs` owns sandbox per-repository quota text parsing. `rust/core/src/sandbox_lifecycle.rs` owns sandbox release and work-preservation decisions. Their TypeScript wrappers require the N-API capabilities without TypeScript fallbacks; coc-sandboxes must use these exports.

`native-bindings.ts` is committed so `npm run build` stays plain `tsc`. CI regenerates it and fails on drift. It is `.ts`, not `.d.ts`, so consumers receive the declarations. After any `#[napi]` change, run `npm run build:native -w packages/coc-native` and commit the result. Doc comments belong on the Rust. UTF-16 index notes that Rust cannot express belong on the TypeScript alias.

`rust/core/src/shared_git` owns server-side remote normalization, historical remote hashes, canonical origin IDs, clone matching, PR web URL parsing, positive PR creation evidence and created-time PR ordering. `src/shared-git.ts` and `src/pull-requests.ts` require their capabilities without a TS fallback. Tool-call merge decisions and stable PR ordering return indexes into original JS records, preserving host fields and references; JS Date/Number primitives project ordering facts. The dashboard uses coc-shared's browser implementations and `git/generated-types.ts`, copied from the Rust bindings by `scripts/shared-git-types.mjs` during `build:native:core`. Boundary tests compare both implementations, including persisted IDs, creation envelopes, repo scopes and null/omitted fields.

`rust/core/src/shared_models.rs` owns model DTOs and server reasoning capability/selection rules. `src/shared-models.ts` requires the native capability without a TS fallback and maps native null returns to undefined. `scripts/shared-model-types.mjs` generates `src/generated-model-types.ts` and coc-shared's `models/generated-types.ts` from Rust bindings during `build:native:core`. The dashboard keeps the browser reasoning implementation; boundary tests compare capability precedence, defaults, variants, errors and undefined result fields.

`rust/core/src/shared_editor` owns Markdown structural parsing and text matching plus the five-strategy comment-anchor relocation pipeline. `src/shared-editor.ts` requires this capability; server comment relocation and workspace-name matching call Rust. Anchor strings cross N-API as UTF-16, preserving code-unit offsets, hashes and lone surrogates. `scripts/shared-editor-types.mjs` generates native and browser editor contracts and anchor defaults during `build:native:core`. The dashboard keeps its TS parsing/anchors and browser-only rendering. Parity tests cover selection ranges, context/fuzzy/fallback matching, line endings, fences, tables and inline spans.

`rust/core/src/shared_chat.rs` owns server prompt visibility, attached-file parsing, chat titles/previews, SSE frame parsing and the history page size. `src/shared-chat.ts` requires the capability without a TS fallback and preserves undefined SSE metadata fields. Strings cross N-API as UTF-16, including unpaired surrogates and preview cuts. `scripts/shared-chat-types.mjs` generates native and coc-shared chat declarations and constants from the built addon during `build:native:core`; CI checks both files for drift. Dashboard helpers stay TypeScript, with native/browser parity coverage.

`rust/core/src/shared_runtime.rs` owns task-context validation, stopped/restart-resume readers, checklist folding, live tool/residual status, draft/folder validation and closed-sandbox wording. `src/shared-runtime.ts` requires the capability and keeps original metadata state references after native validation. The JSON boundary carries records, never executable code. `scripts/shared-runtime-constants.mjs` generates native and browser lifecycle contracts/constants from Rust; the dashboard keeps its TS helpers.

`rust/core/src/shared_reference.rs` owns durable references, relay paths, Ralph/style rules, thread-result helpers and settled-PR checks. `shared_reference_data.json` also owns shared wire constants. `scripts/shared-reference-types.mjs` generates native/browser reference contracts and data; dashboard helpers stay TypeScript. Server packages use native exports and type-only shared imports; the CoC browser-boundary test guards emitted imports and reexports.

`rust/core/src/forge_utils/` owns the pure helpers behind forge's `src/utils`: version comparison, AI response JSON/field extraction, `{{variable}}` templates, message and reply previews, final-reply/latest-note text over stored turns, and paste-content heuristics. `src/forge-utils.ts` requires the capability without a TS fallback; forge's util files re-export or thinly wrap it. AI field values cross as JSON text so key order and number text survive; template values are rendered by JS and substituted in Rust. File, HTTP, glob and process helpers stay in forge (Node IO wrappers).

`rust/core/src/forge_review/` owns the pure logic behind forge's `src/review`: review statistics (as JSON text, so `byCategory`/`byRule` keep first-seen order), the pass/needs-attention/fail assessment, tolerant JSON extraction from AI replies, finding normalization into comment inputs, and the review prompt. `src/forge-review.ts` requires the capability without a TS fallback. Forge keeps the session state machine, the Copilot SDK call, ids/timestamps and the filter/group/merge helpers. Findings parsing errors on odd value types (non-string severity, `null` entries) with the messages the old TS threw.

`rust/core/src/forge_connectors/` owns the pure text logic behind forge's `src/connectors`: `devtunnel port list` parsing (JSON and table, with the port URI), `devtunnel connect` forwarded-port parsing, the devtunnel command error summary, ssh permanent-error and last-stderr-line rules and the retry delay text. `src/forge-connectors.ts` requires the capability without a TS fallback. Forge keeps process spawning, health polling, timers and connection state. `src/devtunnel/` keeps its own host-side port parser.

`rust/core/src/forge_git/` owns the pure text logic behind forge's `src/git`: git version parse, the merge-tree conflict check, push noise filtering and the up-to-date check, `ls-remote --symref` default branch, whitespace token splitting, `config --get-all` values, `--left-right --count` parsing, commit hash validation, the cherry-pick and `git am` conflict checks and non-empty name lists. `src/forge-git.ts` requires the capability without a TS fallback. Forge keeps process spawning, WSL routing, temp files and the git ops store. Most of `src/git` already ran through the gix/git addons (`git/*` core modules), so this area adds only the remaining output parsing.

`rust/core/src/forge_skills/` owns the pure text logic behind forge's `src/skills`: SKILL.md version and frontmatter metadata parsing, `## Section:` extraction, frontmatter stripping, GitHub/ClawHub URL parsing, the local-path check, repo links found in a ClawHub page and the first-line description. `src/forge-skills.ts` requires the capability without a TS fallback. Forge keeps skill copying, downloads, the installer and updater, the resolver's fs scans and the bundled-skill registry. Folder reading for the server already lives in `rust/core/src/skills/`.

`rust/core/src/forge_queue/` owns the pure rules in forge's `src/queue` that were still TypeScript: follow-prompt text, the pause-hours and task-delay limits and `queue_` process id helpers. `src/forge-queue.ts` requires the capability without a TS fallback. The queue state, gates, history and scheduling already run in `queue_state/` and `queue_scheduler/`; forge keeps the event-emitting manager, the executor loop and the repo registry (process, timers and path glue).

`rust/core/src/forge_tasks/` owns the pure text logic behind forge's `src/tasks`: task file name parsing and sanitizing, the create-task, create-from-feature, plan system and discovery prompts, the go-deep prefix, AI response cleanup, created-file path candidates and discovery response parsing. `src/forge-tasks.ts` requires the capability without a TS fallback. Forge keeps js-yaml status and related.yaml reads and writes, folder scans, task operations and the `existsSync` check on created-file candidates.

`rust/core/src/shared_helpers/` owns the config registry, defaults and admin decisions; browser command/approval/annotation rules; provider routing, quota and retry decisions; wall-clock/scrub and repo-event schedule rules; image/preview policy; and CI/conflict repair prompts. Config style validation and normalization call `shared_reference`'s public APIs; validation preserves input-key order, and normalization uses its UTF-16 API for lone surrogates. `src/shared-helpers.ts` and `src/shared-config.ts` require this capability without a TS fallback. Host adapters retain original records and perform planned mutations, Date parsing and locale display. The JSON wire preserves nonfinite numbers, undefined properties and UTF-16 strings with a per-call marker absent from input keys. `scripts/shared-helper-types.mjs` generates native/browser contracts and config trees from Rust bindings and `config-registry.json`; edit that registry and its field-type descriptors to add settings. The dashboard keeps TS decision implementations. Boundary tests compare every admin definition, exact limits, private suffixes, DST, routing evidence and prompt bytes.

## Binary resolution

1. `COC_NATIVE_PATH`, `COC_NATIVE_SDKS_PATH`, `COC_SYMBOLS_LSP_PATH` or `COC_WEBVIEW2_PATH` / `COC_WKWEBVIEW_PATH`.
2. The locally built triple-qualified binary.
3. `prebuilt/<triple>/`.
4. Addon and WebView helpers throw. `symbolsLspStatus()` reports `loaded: false` until `loadSymbolsLspBinary()`.

Inside `app.asar`, candidates are rewritten to `app.asar.unpacked`. Resolution is cached. `resetNativeAddonCache()` clears it for tests. N-API binaries are ABI-stable across Node 24 and Electron. Release triples: `linux-x64-gnu`, `linux-arm64-gnu`, `darwin-arm64`, `win32-x64-msvc`.

### Desktop WebView2

Windows x64 helper. COM is STA on the main thread, which owns every window and controller. Stdin only queues commands. CDP is a desktop-main transport, never a renderer API. Method names are `Domain.command`.

- Commands and ordinary replies cap at 1 MiB. A correlated pending annotation reply may be 28 MB. Capture is a PNG data URL, 16 Mi pixels, 20 MiB. CDP requests retire at 60s and on close, crash, or shutdown without stopping other views.
- Navigation history emits `visited` only from successful completion or a committed same-document source change. Titles emit only after that. Popups keep the root tab's history. Favicons are at most 64 KiB and never on popups or errors.
- An approved `navigate` authorizes that exact HTTP(S) origin for the active view's control lease, up to 256 origins. Return navigations keep the POST body. New views start empty.
- Downloads stay in the native operation. No URL replay. Pending approval expires in 60s. Caps: 8 pending, 20 total. `download-decide` accepts only a main-owned absolute Windows path. Approved downloads survive tab close on a hidden controller. Browser-process failure cancels all of them.
- ClickOnce is an isolated `--clickonce` mode. It accepts one bounded HTTPS URL and never a local executable path. Acceptance does not prove an app opened.
- Hosted pages get no host objects. Navigation is HTTP(S), plus `about:blank` inside auth popups. SSO uses the OS primary account and does not change organization policy.
- `build:native` includes this helper only on Windows x64.

Real contracts need Windows x64, a built addon, `COC_DESKTOP_E2E=1`, and `packages/coc-desktop` `test/e2e/browser-engines.e2e.test.ts`. Missing runtime is a failure, not a skip.

### Desktop WKWebView

macOS 14+ helper, same stdio JSON-line protocol, 1 MiB frames, 28 MB only for a correlated annotation reply. The main thread runs AppKit as an accessory. The profile directory is held with an advisory lock. `build:native` builds it only on darwin arm64/x64. Navigation bookkeeping and download lifecycle use `skiff`; engine commands and window geometry stay backend-specific.

## Authentication capability

`auth` (auth-sdk submodule) is Node-free. Shared secrets, DTOs, clocks, storage, and errors are vendor-neutral. `auth::microsoft` owns Microsoft OAuth and Azure CLI. Scope policy and cache ownership stay with the caller.

Node exports:

| Export | Notes |
|--------|-------|
| `MicrosoftTokenProvider` | Long-lived provider; `source: 'oauth'` or `'azure-cli'`, `refresh: 'auto' \| 'never'` |
| `MicrosoftOAuthSignIn` | One-shot `beginBrowser()`/`beginDevice()` then `wait()`; never opens a browser |
| `exchangeMicrosoftRefreshToken` | One-shot refresh exchange; errors expose `status` and allowlisted `rejection` |
| `readGitHubCredential` | One-shot `{token, host, login}` snapshot |
| `acquireClaudeCredential` | One-shot Claude access token; refresh secrets stay native |

Nothing instantiates these automatically. Each call or handle owns its cancellation; timeouts range 100..900,000 ms (default 30,000; sign-in 300,000). Errors are sanitized `AuthError` codes; raw provider messages are discarded. JavaScript token strings cannot be zeroized, so callers must never log or persist them.

- Refresh exchange accepts caller-owned secrets and returns secret-wrapped fields. Responses expose access token, type, `expiresIn`, optional scope, and a rotated refresh token. Never ID tokens. Errors keep safe codes, HTTP status, and allowlisted `rejection` values. No provider payload.
- Each Node request owns cancellation and a 100..900,000 ms deadline (default 30s). Completion rechecks cancellation before publishing tokens.
- OAuth verifies ID-token signature, issuer, audience, tenant, object id, and nonce. It uses PKCE and state. The loopback callback is `http://127.0.0.1:<port>/` and the exact root path. Scopes require `openid`, `profile`, and `offline_access`.
- Access tokens stay in memory. Only SDK-owned refresh credentials enter the OS store. Windows blobs are UTF-8 within Credential Manager's 2,560-byte limit. `selection: 'active-account'` pins identity on first use and fails later changes with `AccountMismatch`. No silent account fallback.
- `never` allows one successful noninteractive acquisition. Forced renewal under `never` rejects. Azure CLI token requests pass only `--subscription`. Tenant is enforced on the response, not with `--tenant`.
- Claude acquisition coordinates in Rust, persists compact JSON, and uses `/usr/bin/security` with the CLI reader's `apple-tool:` partition. Writes send one bounded hex command on stdin. Callers that share credentials share one private coordination directory.
- Kusto, ADO, and Teams Azure CLI credentials renew on demand. Teams MCP production callers use the connector's native OAuth owner and do not import Copilot's cache.
- The `auth` executable uses the default `cli` feature and is independent of Node. Library consumers disable default features to omit CLI dependencies. JSON Lines masks secrets to eight leading and trailing characters. Sixteen characters or fewer, and URL queries, are fully masked. `--show-secrets` is explicit. Install: `cargo install --locked --path auth` from `rust/`.

### GitHub authentication

`auth::github` imports the selected CLI credential. It does not log in, refresh, expire, persist, or exchange a service token. The host supplies an absolute config path. Lookup order is `authTokens[host:login:github].token`, `authTokens[host:login].token`, then `copilotTokens[host:login]`. Only an absent or empty file token allows OS lookup. Linux is file-only. Nonempty tokens do not fall across sources. Deadline is 10s. Stream cap is 16 KiB. Cancelling one request cannot dispose another. Copilot RPC and service authorization stay in TypeScript.

## Teams capability

`src/teams.ts` exposes one `TeamsIc3Session`: `connect()`, `request()`, and `dispose()`. The caller supplies one `getCredential({purpose, forceRefresh, signal})` provider and owns its disposal. The provider selects the account; Rust pins it at connection and rejects later credential account changes. Connection acquires metadata in TypeScript without a Teams request. Reads and writes request transient credentials through the same provider; read HTTP 401 permits one forced refresh, and writes never replay. Provider failures cross the native boundary as sanitized authentication errors.

The native session provides `connect`, `request`, `cancel(requestId)`, and `dispose`; the wrapper owns request IDs, deadlines, and AbortSignals. Each request returns its promise directly. Cancellation affects one request; disposal cancels all requests and revokes pending results. Cursors remain opaque and session/collection scoped. Rust owns protocol encoding, response projection, and delivery errors. Callers own recipient checks, source authorization, reaction meaning, and retries. History preserves `chatKind` and numeric `rootMessageId`; thread reads include the root on the first page. Protocol contracts: [teams crate AGENTS.md](sdks/messaging-sdk/crates/teams/AGENTS.md).

## Repo files

Rust is the only whole-repo walker. `RepoFiles` is one root's index owner. `dispose()` rejects later calls. Listings and walks exclude `.git` from indexes. Flat listings may still show it. Names sort with `feruca` CLDR root collation. Ignore rules match Git for directories and ripgrep for file walks.

- `read_blob` accepts UTF-8 text through 10 MiB inclusive. Binary reads and content replacement stay at 1 MiB.
- `deleteEntry` refuses the workspace root, `.git`, symlinked ancestors, and unsupported reparse points. It unlinks planned entries and does not force-remove a directory. Partial deletion is reported and not rolled back. Every mutation refreshes indexes before settling. The CoC route also requires a physical workspace and live default-on `features.explorerDelete`.
- Replace uses `regress` over UTF-16 code units so JavaScript `RegExp` semantics hold. Do not swap in the `regex` crate. Parity: `test/repo-files-replace-parity.test.ts`.
- `resolve_in_root` is lexical. On Windows a drive prefix replaces the root, so same-drive `C:x` is rejected. Drive letters compare case-insensitively. Directory names compare case-sensitively.
- Quick-open ranking is basename tier, descending fuzzy score, scored-target length, full-path length, then snapshot index. ASCII-only case folding. Match indexes are UTF-16. Change `repo_index::score` and `packages/coc/test/support/fuzzy-file-score.ts` together.

## Symbol index

Bump `INDEX_SCHEMA_VERSION` on any extraction or table change, not only DDL. Sync keys are size, mtime, and hash, so a rules change otherwise leaves stale rows forever. `open` drops every table on `user_version` mismatch. Search orders `KIND_PRIORITY` before path: macro, class, type, method, function, prototype. `kind` is free-form text. Reference queries use the filtered occurrence table, not every identifier. A file's definition and occurrence rows are replaced together. Unreadable files keep their previous rows.

## Content search

One fresh parallel walk. Caps: 500 matches, 20 per file, files over 1 MiB skipped, 1 line of context. `truncated` covers all of those. Binary files are skipped by NUL detection. `startColumn` and `endColumn` are UTF-16 offsets into the returned `text` and stay valid when the line is truncated. A bad regex or path is `InvalidArg` (HTTP 400). There is no cancellation.

## Dangerous command guard

A hardcoded disallow list. `matched: false` is not a safety claim. Commands split on `;`, `&&`, `||`, `|`, and newlines. Quoting is not parsed. Each rule needs a lookalike test that must not match. `tryMatchDangerousCommand()` returns `null` when the capability is missing, and callers treat null as "run it". `loadNativeDangerousCommandGuard()` still throws.

## Git

Reads use `gix` (`=0.87.0`). Mutations, `git status`, unified diffs, and network operations (`push`, `pull`, `fetch`, `clone`) shell out to `git` from Rust. Credential helpers and SSH keep working. No Node `git` spawn remains on request paths. WSL routing stays in Forge. Rust executes host Git only.

- Host summary and working-tree status use at most four Tokio blocking tasks, not libuv workers. Waiting for a status slot is asynchronous. Other Git exports retain their existing executor and mutation guards.
- Failures cross the boundary as `git <args> failed: <stderr>`. Default timeout is 30s. Each stream caps at 50 MiB. Exactly one trailing newline is stripped.
- Network operations and unbounded work pass `timeout: 0`. Merge, rebase, `am`, `format-patch`, push, pull, and fetch use 600s.
- `GitCommandOptions::env` layers on the inherited environment. Never replace it. `GIT_TERMINAL_PROMPT=0` on network commands.
- Paths stay repository-relative. The UI joins them in TypeScript.
- `src/git.ts` guards every export. Add each new `#[napi]` function to that tuple.
- One porcelain parser. WSL runs git in TypeScript and hands the text to `parseGitStatusPorcelain` / `parseGitBranchStatus`. Do not unquote C-quoted paths.
- `resolved_git_dir` returns `git_dir()`, never `common_dir()`, so worktree rebase state stays visible.
- `discover_workdir` stats the path first. A missing path, a non-repo, and a bare repo are `null`. The addon takes an absolute path. `path.resolve` stays in Node.
- `upstream_config` reads raw branch config and must not go through `find_upstream`. It has to work for a never-fetched upstream.
- `safe.directory` uses `run_git_global` because `run_git` prepends `-C`. Append with `--add`. Never replace the list. What the entry says stays in TypeScript.
- Patch stores are scoped by workspace, root, execution, and source. Refresh and disposal revoke generations and kill the direct Git child. Authentication stays in TypeScript. `git diff --no-index` exits 1 when files differ. That success code is set in Rust, not by a JavaScript caller.
- Commit-log decoration (`%D`) reads every ref and is the expensive part. Do not port a one-child `git log` onto `git::log` without counting that cost. Do not cache `gix::Repository`: config is snapshotted at open.

## Notes filesystem

No JavaScript fallback. Root resolution and `localeCompare` sorting stay in Node. `notesTree` returns raw readdir order and `.order.json`.

- Selected roots use `resolve_safe_notes_path`: lexical containment, then canonicalize the existing prefix. A dangling symlink is rejected. The default-root allow-list is computed in Node and passed in.
- `resolveSafeNotesPath` is the shared export. Do not keep a TypeScript copy.
- Error text is `[notes-fs:<code>] ` plus the reason. Status codes are the HTTP contract.
- A conflict is `{ status: 'conflict', currentMtime, currentContent }`, compared after `Math.round`. A missing file is not a conflict.
- Writes are atomic via a containment-checked `.tmp` rename. A successful write updates the live Rust search index in process. Index failure does not fail the save. A directory rename that exceeds the bound falls back to full `refresh()`.
- The capability guard in `src/notes-fs.ts` lists every export.

## Notes sync planners

`rust/core/src/notes_sync/` holds the notes sync engine's pure planners: `planSyncMirror` (the mirror copy's mkdir, delete and copy-or-compare steps over two tree snapshots) and `planSyncUnionMerge` (the reconcile's per-path outcomes and `.local` variant names). Synchronous. Snapshots, git, locking, ordering and applying the plans stay in `packages/coc/src/server/sync/`.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/sync_mirror/golden.json` (from `generate-golden.cjs`, which runs the pre-port code over an in-memory filesystem with Linux, Windows and macOS name semantics and cross-checks case-sensitive cases on disk). `packages/coc/test/server/sync-mirror-parity.test.ts` replays the disk cases through the new apply path.
- Name lookups follow each side's `NameFolding`: NFC when normalization-insensitive, then per-code-point single-character uppercase when case-insensitive. Destination paths use the source's spelling, as `path.join(dest, name)` did. The plan updates its destination model as it goes, so later steps see earlier writes.
- Union-merge paths sort by UTF-16 code units (JavaScript `sort()`). Text is valid UTF-8 without NUL.

## Agent CLI transcripts

Read-only. `readCopilotSessionState(dir, id)` reconstructs Copilot `events.jsonl`; `TranscriptStore` (`claude` or `codex`) walks a store, caches list metadata by mtime and size (LRU, default 2,000 files), reads one conversation, and scans `snippets`. No CoC server code calls these since the CLI Sessions browser was removed; the Rust `transcripts::json` helpers are shared by other modules.

- Output is pinned to the TypeScript parsers it replaced: `test/fixtures/transcripts/golden.json`. A deliberate output change updates the golden in the same change; add a corpus file for every new edge case.
- Values use `transcripts::json::Json`, not `serde_json::Value`: insertion-ordered keys and `Number.prototype.toString` printing keep stringified tool results identical to `JSON.stringify`. `float_roundtrip` keeps number parsing exact.
- Lines split on `\n`, decode lossily, and trim with the JavaScript whitespace set. A Copilot `null` line makes the whole log `null`, as the old parser's throw did.
- Walks skip symlinks and visit names in byte order (libuv's sorted `readdir`). Snippet windows count UTF-16 code units of the full-string `to_lowercase`.
- Conversations cross the boundary as JSON text; list metadata as N-API objects.

## Skills

`readSkillFolder(root)` lists one skills root; `readSkillDirectory(dir, name)` reads one skill; `parseSkillMd(text)` is synchronous. Which roots, precedence, dedup, `source` labels, usage order and the workspace cache stay in `packages/coc/src/server/skills/skill-handler.ts`.

- Pinned to the TypeScript reader it replaced: `rust/core/tests/fixtures/skills/golden.json` (`generate-golden.cjs`) covers edge cases and every `SKILL.md` in the repository. Add a case for every new edge case.
- No YAML parser, by design: the old regexes run on `regress` over UTF-16, so `\s`, `^`/`$` line terminators (`\u2028`, lone `\r`) and offsets match `RegExp`. A BOM hides the frontmatter, as before. The no-frontmatter fallback cuts at 97 UTF-16 units and may end in a lone surrogate, so results cross as JSON text.
- Folder listing skips symlinks (on Windows every reparse point, as libuv's `Dirent` did) and follows them for `SKILL.md`, `references/`, `scripts/` and `readSkillDirectory`. Unix names are byte-sorted (libuv); file lists sort by UTF-16 units. A missing `SKILL.md` drops the entry; an unreadable one keeps it without fields.

## GitHub REST client

`GitHubRestClient` (one per token and host) replaces `@octokit/rest` for the Rust providers port. Tokens come from the caller; account resolution stays in TypeScript. Requests run on napi's tokio runtime, not libuv workers. Transport is `reqwest` 0.12 on rustls with webpki roots, the SDK addon's stack.

- `request(route, paramsJson)` takes an Octokit method name (`pulls.list`, table in `core/src/github/endpoints.rs`) or `'METHOD /path/{var}'`. `request.rs` ports `@octokit/endpoint` `merge`/`parse`: RFC 6570 path encoding, `encodeURIComponent` query in caller order with literal `+` in `q`, JSON body in caller order, `token`/`bearer` auth, and `fetch`'s `text/plain;charset=UTF-8` on an empty `PATCH`/`PUT`. Parameters are `transcripts::json::Json`, so key order survives.
- HTTP failures resolve `ok: false`; the wrapper throws `GitHubRequestError` (`name: 'HttpError'`, Octokit's `status` and `message`, `response`, redacted `request`) plus `kind` (`unauthorized`, `forbidden`, `not-found`, `rate-limited`, `not-modified`, `http`, `network`) and `rateLimit`. A network failure is status 500 with no response. Only a bad route or non-object parameters rejects.
- `graphql(query, optionsJson)` is `octokit.graphql` (`core/src/github/graphql.rs`): `{ query, variables }` built as `@octokit/graphql` does (option keys `method`/`baseUrl`/`url`/`headers`/`request`/`mediaType`/`operationName` stay options; `query`/`method`/`url` as variables reject with Octokit's message), posted through the same request path, `/api/v3` bases to `/api/graphql`. HTTP failures resolve as the REST error; a truthy `errors` member resolves as `graphqlError` (`Request failed due to following response errors:\n - ...`, request options, headers, body), thrown as `GitHubGraphqlResponseError` (`name: 'GraphqlResponseError'`, `errors`, `data`). A variable set to `undefined` is dropped by `JSON.stringify` before Rust sees it.
- Paging and cancellation stay with the caller. Unit and fixture-server tests in `core/tests/github.rs`.

## Azure DevOps REST client

`AdoRestClient` (one per bearer token and base URL, standing for one SDK client object: `WebApi`, `GitApi`, `WorkItemTrackingApi`) replaces `azure-devops-node-api` for the Rust providers port. Tokens come from the caller (`MicrosoftTokenProvider`). Same tokio runtime and `reqwest`/rustls stack as the GitHub client.

- `request(method, paramsJson, bodyJson)` takes an SDK method name (`git.getPullRequests`, table in `core/src/ado/endpoints.rs`) and named route/query parameters. `request.rs` ports `VsoClient`: `OPTIONS <base>/_apis/<area>` location lookup (cached per client after a described answer), `autoNegotiateApiVersion`, `replaceRouteValues`, `queryParamsToString` (`a.b=` nesting, `,`-joined arrays, `encodeURIComponent` keys such as `%24top`, query order fixed by the SDK method), `path.join` + legacy `url.resolve`, and `JSON.stringify(body, null, 2)`. `resourceAreaUrl(areaId)` is `WebApi._getResourceAreaUrl`.
- Headers: `Accept: <type>;api-version=<negotiated>`, `Authorization: Bearer`, `X-TFS-FedAuthRedirect: Suppress`, JSON Patch content type for work-item writes. Redirects are followed manually (50, same verb and body, auth kept, no HTTPS downgrade); nothing is retried.
- typed-rest-client rules: 404, empty and non-JSON bodies (a 203 sign-in page) resolve with a `null` result; above 299 the error message is the body's `message` (`TF400813: ...`), else the body, else `Failed request: (<status>)`, with `statusCode`, `result`, `responseHeaders` and `rateLimit`. Stream methods (`git.getItemText`/`getItemContent`) return the body of any status. Failures resolve `ok: false`; the wrapper throws `AdoRequestError` with `kind` (`unauthorized`, `forbidden`, `rate-limited`, `http`, `network`, `location`). Only an unknown method or bad JSON rejects.
- Contract deserialization (dates, enum names) is done by the caller (the providers port reads them in Rust). Unit and fixture-server tests in `core/tests/ado.rs`.

## Git providers

`rust/core/src/providers/` is the old `coc-git-providers` package: provider-neutral `PullRequestsService` / `WorkItemsService`, the GitHub and Azure DevOps adapters (on the REST clients above), the ADO token and identity resolvers, `ProviderFactory`, and connected accounts (remote parsing, rule matching, GitHub device flow, Azure CLI accounts). `rust/napi/src/providers.rs` is a JSON-in/JSON-out surface (`providers_call`, `providers_call_sync` for pure functions, `providers_token_*`, `ProviderServiceHandle`); `src/providers/index.ts` keeps the old API on top of it.

- Results cross as `{ ok, value }` / `{ ok, error }`; the wrapper rebuilds `PullRequestPreconditionError`, `AutoMergeRefusedError`, `HttpError` (`status` and `statusCode`), `GitHubGraphqlError`, `AuthError(code)` and abort errors. Dates are revived by key name (`createdAt`, `mergedAt`, ...).
- Host work stays in TypeScript behind callbacks: the Microsoft token (`MicrosoftTokenProvider`, set by `providers_configure`), and `fetch` / `az` for the accounts functions. Network errors on ADO become `HttpError` with `status` 0.
- `getFileBytes` crosses as base64 and returns a `Buffer`. Optional service methods exist only when `capabilities()` lists them.

## MCP OAuth token storage

`rust/core/src/mcp_oauth/` reads Claude Code, Codex and Copilot SDK MCP OAuth stores and owns pending OAuth state plus Copilot cache maintenance. The store interface is synchronous; maintenance is asynchronous.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/mcp_oauth/golden.json` (from `generate-golden.cjs`) covers keys, Keychain service/account names, status, secret lookups and the exact bytes `clear` writes. JSON uses `transcripts::json::Json`; rewrites move integer-like keys first, as V8 does.
- macOS shells out to `/usr/bin/security` so Claude Code's `apple-tool:` Keychain ACL never prompts. Linux searches the Secret Service by `service` and `username` (`dbus-secret-service`, as auth-sdk); locked items are skipped. Windows reads nothing. Every failure is "no secret".
- A JavaScript `readSecret` is called from Rust; its exception propagates, a non-string answer is no secret. Each store caches lookups 10 s and clears the cache on `clear`.

## Process database

`store::schema` owns the process database's tables, indexes, triggers, migrations and `user_version` (42; floor 39). forge's `SqliteProcessStore`, `SqliteQueueStore` and `SqliteTaskGroupStore` hold no SQL (list, search and streaming-turn reads are typed `NativeDatabase` methods): `store::process` (process CRUD, history paging, pin/archive, turn actions, fork turn copy, seen state), `store::conversation` (append turn-index claim and activity stamp, truncation), `store::workspace` (workspace CRUD, id rename, storage counts), `store::prompt_history` (completion, autocomplete rows, recent prompts) and `store::relay` (owner and relay projections). `store::queue` and `store::task_group` own `SqliteQueueStore` and `SqliteTaskGroupStore` (`NativeQueueStore`, `NativeTaskGroupStore`). forge keeps the row-to-domain mapping, metadata envelopes, partial-update merges, text handling (LIKE escaping, previews, prefix matching) and the change event bus.

- `initializeProcessDatabase(db)` and `NativeProcessStore` take a `NativeDatabase` and run synchronously on its writer connection, so they join an enclosing `db.transaction`. A database below the floor fails with `NativeSchemaTooOldError` before anything is written.
- DDL in `store/schema_sql.rs` is byte-identical to the TypeScript it replaced: `sqlite_master` keeps statement text. Parity: `test/fixtures/store/schema-golden.json`, replayed by `rust/core/tests/store_schema.rs` and `test/process-store-schema-parity.test.ts`. A schema change bumps `SCHEMA_VERSION` (and forge's mirror) and updates the golden in the same change.
- `update_process` and `update_user_turn_field` accept whitelisted columns only.
- An append is several calls inside one `db.transaction` (`claimTurnIndex`, the JS `makeTurn` callback, `insertTurns`, `touchProcess`), because the turn is built in JavaScript from the claimed index; pending messages are a read-update of the metadata envelope through `getProcessRow`/`updateProcess`.
- `update_workspace` takes whitelisted columns; `link_child` runs its match-then-update-or-insert in one transaction.
- Each store's loader refuses a binary without its handle (`does not export the queue store`, …); the process store also checks for its newest method.

## Filesystem watch batching

`rust/core/src/watch/` is the subscription state machine. One native watcher per canonical root. The last unsubscribe closes it. Filters use extensions, ignored prefixes, and cached nested Git ignore rules. `.git` is excluded. Paths are root-relative and forward-slashed.

Batches dedupe and sort, at most 4,096 paths and 1 MiB of path bytes. Ingress overflow at 1,024 events becomes a rescan. Backend errors, root changes, and structural directory events clear partial paths and require a full reload. Windows UNC roots poll once a second. A 100 ms health check discovers missing roots.

`NativeWatchService` delivers through one unreferenced TSFN. Active-id gates drop callbacks after disposal. Server consumers share `shared/native-watch-service.ts`. Equal workspace ids on different local servers stay isolated. Tests inject batches. Real filesystem watches live in core.

## PTY

`rust/core/src/pty/` runs the web terminal's shells on `portable-pty` (Unix pty pair, Windows ConPTY). `src/pty.ts` `spawnPty()` is the `node-pty`-shaped `IPty` the server uses; `node-pty` is no longer a dependency.

- Reader, writer and waiter threads per process. `write` only queues. Output decodes as streaming UTF-8 and never splits a character across events. Exit comes last, once, after up to 1s of output drain; nothing follows it.
- Exit is `{ exitCode, signal }`: on Unix `signal` is the terminating signal or `0`, and `exitCode` is `0` when signalled. Windows has no `signal`.
- `kill(signal)` defaults to `SIGHUP` on Unix and is a no-op after the exit. Windows terminates the process and ignores the signal.
- One referenced TSFN per process, released with the exit event, so a running shell keeps Node alive.
- Env follows `node-pty`: `TERM` from `name`, `PWD` from `cwd`, and parent-terminal variables dropped when the env is `process.env`. ConPTY sideloads a `conpty.dll` only from the DLL search path; none ships, so Windows uses the inbox ConPTY.

## Dev Tunnels

`@plusplusoneplusplus/coc-native/devtunnel` exports the Electron-free profile runtime and injectable Node bridge in `src/devtunnel/`. `rust/core/src/devtunnel/manager.rs` owns HostManager's intent, transitions, generations, readiness, deadlines, recovery and notification decisions. The bridge only executes effects; late binding, child and probe results cannot affect a stopped or replaced host.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/devtunnel/golden.json` (from `generate-golden.cjs` over the pre-port build) covers port-list/show/host parsing, failure classification, the reconcile command sequence, CLI resolution, URLs, timing knobs, tunnel IDs and the config file bytes. Patterns run on `regress` so they stay the TypeScript regexes verbatim; ports are `f64`.
- `src/devtunnel/profiles/coc.json` is the immutable version-1 default, exported as `coc-native/devtunnel/profiles/coc.json`. `SHORTCUTS_PROFILE` selects bounded UTF-8 JSON; explicit `profile`/`profileFile` wins, both together are invalid, and invalid selections never fall back. Profiles select only host-registered pairing adapters; the built-in CoC adapter requires its native discovery filename, environment names and CLI directory.
- Runtime inputs remain caller-owned: data directory, port, store and environment. Preferences use atomic `desktop-devtunnel.json` writes, with missing = off and malformed reads surfaced. Start/Stop persist enabled; Retry does not. The cached canonical public URL clears when the tunnel ID changes.
- The manager owns only one tunnel child, never a CoC server. While enabled, failures reconnect with jittered backoff; Online arms periodic re-hosting and optional liveness probes. Two zero-host probes disconnect; unknown/error/timeout results preserve misses. Wake/unlock nudges probe or retry now. Stop/dispose revoke pending work and clear all timers.
- `test/devtunnel/` preserves the public API and real-process contracts, including per-OS tree kills. Run `npm run test:run -- test/devtunnel --maxWorkers=1` after building the addon.
- The reconcile is a sans-IO step machine (`devTunnelReconcileStep`): the caller runs each command, so injected runners keep working.
- `runDevTunnelCli` never rejects. Missing binary is `spawnError.code: 'ENOENT'`; a timeout kills the tree with `SIGTERM` and appends `timed out after <n>s` to stderr; each stream caps at 1 MiB.
- Children lead their own process group on Unix, so kills reach grandchildren. Windows hides the window and kills with `taskkill /T /F`. `.cmd` paths run through Rust's `cmd.exe` escaping. Process tests use a fake `devtunnel` script (`core/tests/devtunnel_process.rs`).
- `NativeDevTunnelHost` holds a referenced TSFN until its exit, which comes last and once.
- Spawning, supervising and tree kills live in `core/src/child_process.rs`, shared with ACP and Codex; do not add another copy.

## ACP connection

`rust/core/src/acp/` is the Agent Client Protocol wire layer for `coc-agent-sdk`'s `AcpSDKService` (Freehand and any other ACP agent): spawn, newline-delimited JSON-RPC 2.0, request ids, agent→client requests, close on exit with the stderr tail, dispose. `src/acp.ts` `AcpConnection` keeps the old callback API (`onNotification`, `onRequest`, `onExit`, `request`, `notify`, `dispose`, `closed`). Turn orchestration, permissions, MCP config, usage accounting and timeouts stay in coc-agent-sdk.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/acp/golden.json` (`generate-golden.cjs` over the pre-port build) records each `scenarios.json` entry played by `fake-agent.cjs` (node) through `replay.cjs`. `core/tests/acp.rs` replays it against the core, `test/acp-boundary.test.ts` through the wrapper. Add a scenario for every new wire edge case.
- Everything the agent says (notifications, agent requests, responses, `closed`) arrives through one referenced TSFN in wire order, one batch per stdout read, so request promises settle after the updates that preceded their response. `closed` comes last and once, after up to 1s of output drain; nothing follows `dispose()`.
- JSON crosses as text: `params`, `result` and `error.data` are the agent's bytes; outbound lines are byte-identical to `JSON.stringify`. A malformed `error.code` becomes `-32603`.
- Writes go through a writer thread and never block the event loop. A failed start throws natively; the wrapper reports it asynchronously as the close reason (`failed to start '<cmd>': spawn <cmd> ENOENT`).
- Dispose sends `SIGTERM` to the agent's process group (Unix) or `taskkill /T /F` (Windows), so MCP children die with the agent.

## JSON-RPC over child stdio

`rust/core/src/jsonrpc_stdio/` is the one connection for agent CLIs that speak newline-delimited JSON-RPC 2.0 on stdio: spawn (`child_process.rs`), writer thread, request ids and response matching, peer→client requests, one ordered event batch per stdout read, `Closed` last and once after up to 1s of drain, dispose with a tree kill. A `Protocol` impl supplies framing (`Trimmed` or Node `readline`), classification, stderr capture (tail or head) and close-reason text. ACP (`acp/`) and Codex (`codex/`) are its two protocols; add the next one (Copilot, Claude) as another `Protocol`, not another connection.

## Codex app-server connection

`rust/core/src/codex/` is the `codex app-server --listen stdio://` wire layer under coc-agent-sdk's `CodexAppServerClient`. `src/codex-app-server.ts` `CodexAppServerConnection` keeps the old API (`start()` with the `initialize`/`initialized` handshake, `request(method, params, timeoutMs)`, `notify`, `onNotification`, `onExit_`, `close`, `alive`). Thread loading, turn start, steering, interrupts, thread config restarts, idle close and exec path resolution stay in coc-agent-sdk.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/codex/golden.json` (`generate-golden.cjs` over the pre-port build) records each `scenarios.json` entry played by `../acp/fake-agent.cjs` through `replay.cjs`. `core/tests/codex_app_server.rs` replays it against the core, `test/codex-app-server-boundary.test.ts` through the wrapper.
- Framing is `readline`'s: `\n`, `\r\n` or lone `\r`, untrimmed, last unterminated line delivered at EOF. `params`/`result` cross as JSON text and stay `undefined` when absent; `error.code` is any JSON value.
- Server→client requests (truthy `method` plus any `id`, even `null`) are refused natively with `-32601 CoC does not handle <String(method)>`; the `request` event (method as JSON text) is only for the debug log.
- Exit message: `Codex app-server exited (exit code N): <last 500 of trimmed stderr>`, stderr kept while under 8,192 UTF-16 units. A failed spawn is `spawn <cmd> ENOENT` with `code`. `close()` is `Codex app-server closed` and kills the process tree.
- `turn.rs` (`CodexTurnTranslator`, napi `NativeCodexTurn`) is one turn's notifications as exec-style events, sans IO: only the turn's own thread and turn id pass, items become `item.*` (file change kinds flattened like `{ ...change, kind }`), deltas `agent_message.delta`, plan updates a `todo_list` item, per-request usage is summed into `turn.completed`, and its `turn/completed` ends it as completed, failed or interrupted. `codexAppServerInput` maps SDK-style input onto `UserInput` items. Pinned to the TypeScript loop it replaced: `rust/core/tests/fixtures/codex_turn/golden.json`, replayed by `turn/tests.rs` and coc-agent-sdk's `test/ai/codex-app-server-turn.test.ts`.
- `items.rs` (napi `readCodexToolItem`) is what a Codex thread item means to CoC: shell commands, file changes, MCP, dynamic and collab-agent calls and web searches become `{ id, toolName, parameters, result | error }` (CoC's own `coc_llm_tools` MCP calls keep bare arguments), an `updated` item with a final status counts as completed, and `todo_list` items become checklist entries. Results go through `tool_result.rs` (`serializeToolResultWithImages`, also used by the Claude provider and Copilot telemetry): an inline base64 image turns a result into `{ content: [...] }` JSON, anything else keeps the caller's formatting. coc-agent-sdk keeps the started/completed bookkeeping, todo snapshots and the file-change diff enrichment (working tree reads). Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/codex_items/golden.json`, replayed by `items/tests.rs` and coc-agent-sdk's `test/ai/codex-items-native.test.ts`. A non-string item `type` or `id` is not a tool call (the TypeScript threw or kept a numeric id).
- `rollout.rs` reads a thread's session rollout under `~/.codex/sessions/YYYY/MM/DD/` (`src/codex-rollout.ts`, `AsyncTask` on libuv): the newest `token_count` (context meter), the newest `turn_context` model (tail 64 KB, then head) and `compacted` records in whole lines from a byte offset (a line still being written waits; a line over 64 KB keeps its 200-unit head and is never parsed). Display metadata: every failure is `null` or an empty scan, never a rejection. The per-turn compaction watcher stays in coc-agent-sdk's `codex-rollout-usage.ts`.


## Agent turn engine

`rust/core/src/agent_turn/` holds the turn decisions every agent provider shares (layer 5 step 3): `timers` (wall-clock cap, idle window with suppression, turn-end grace), `autopilot` (stop Autopilot nudges after a continuation that made no progress) and `stream_errors` (broken stdio and disposed-connection messages). Pure state machines: the caller passes the time in ms and runs the effects. `src/agent-turn.ts` exposes them (`createTurnTimers`, `createAutopilotProgress`, `isAgentStreamDestroyed`, `isAgentConnectionDisposed`); coc-agent-sdk's `IdleWatchdog` keeps one `setTimeout` to `nextDeadline()` with `Date.now()` (so fake timers in tests still drive it), `TurnEngine`'s grace period goes through it, and the Autopilot guard and stream error guard only wire session events and process handlers.

- Lengths that are zero, negative or not finite turn a timer off; the wall-clock cap arms only when the caller has a callback for it. Due timers come earliest first, ties wall-clock, idle, grace. A suppressed idle fire starts a fresh window; a real one leaves the window off until the next activity. Nothing arms or fires after `dispose()`.
- Tests: `core/src/agent_turn/**` unit tests, `test/agent-turn.test.ts` through the addon, and coc-agent-sdk's suites through the wrappers.

### Copilot direct HTTP

`rust/core/src/copilot_http/` is the direct Copilot HTTP path under coc-agent-sdk's `CopilotHttpClient` (titles, commit messages, side notes, comment drafts, `system_one`). `src/copilot-http.ts` `NativeCopilotHttpClient` wraps the napi `NativeCopilotHttp`. Rust owns the endpoint policy, model bindings (`copilotHttpDefaultBindings`), request bodies and the JSON schema subset, the shared `/models` catalog (per credential identity and model, 5 min, own 30 s deadline, cleared on 401), the request (CLI header profile, no redirects, 8 MiB body cap, status categories, safe request ids) and the strict response parser. TypeScript keeps credential reading (Copilot CLI, resolvers, env), an embedder's `endpointPolicy` (passed as `trusted`), the caller's deadline/`AbortSignal` and logging.

- Every failure is a fixed `DIRECT_*` code and message; upstream text never reaches one. `prepare` runs all local checks before a credential is read; `complete` resolves `null` once its `ProviderCancel` fires.
- Message text and the schema pass through as raw JSON, so the body keeps the caller's key order (structured output follows it) and `JSON.stringify`'s escapes, lone surrogates included. Responses with unpaired surrogate escapes, which `JSON.parse` accepts and `serde_json` does not, are read with `\uFFFD` in their place.
- Tests: `core/src/copilot_http/{wire,client}/tests.rs` (every error code against a local fixture), and coc-agent-sdk `test/copilot-http/` through the addon. `COC_COPILOT_HTTP_LIVE=1` runs coc's `direct-copilot-live.test.ts` against the real service.

## Rust front

`coc-server` is step one of moving the server to Rust (strangler pattern): it owns the HTTP port, starts `node packages/coc/dist/index.js serve -p <free loopback port> -H 127.0.0.1 --no-open <args after -->` and reverse-proxies every request to it. It answers nothing itself yet, except one typed call: once Node is healthy it sends `GetServer` through `rust/server/src/rpc.rs` using the `coc-api` types and logs the result. RPC code in Rust must use `coc-api`, no hand-rolled message types. The desktop app starts its server through it when the binary is bundled ([coc-desktop](../coc-desktop/AGENTS.md#server-environment)); `coc serve` and the Docker image do not use it.

```sh
cargo build --manifest-path packages/coc-native/rust/Cargo.toml -p coc-server
packages/coc-native/rust/target/debug/coc-server --port 4000 -- -d ~/.coc-dev
```

- Flags: `--port` (0 picks one), `--host` (default `127.0.0.1`), `--node` (`COC_SERVER_NODE`, default `node`), `--entry` (`COC_SERVER_ENTRY`, default the nearest `packages/coc/dist/index.js` above the binary, then above the working directory), `--ready-timeout <s>` (120), `--forward-stdin` (copy stdin to the child's stdin and close it when stdin ends; otherwise the child's stdin is empty). Everything after `--` goes to `coc serve`.
- stderr carries `[coc-server] listening on http://<addr>` right after the bind and `[coc-server] ready: ...` once the child answers `GET /api/health`. Requests that arrive before that wait (up to 60 s, then 503 with `Retry-After`); a child that is never healthy is stopped.
- Proxying: hyper 1, HTTP/1.1 both sides. Method, path and query, and headers pass through; hop-by-hop headers are dropped; `Host` is kept (the Node server compares `Origin` with it); `X-Forwarded-For` gains the peer, `X-Forwarded-Proto`/`-Host` are set. Bodies stream both ways unbuffered (server-streaming RPC, SSE). Upstream keep-alive uses a pool idling below Node's 5 s `keepAliveTimeout`. An `Upgrade` request (WebSockets) gets its own upstream connection and, on `101`, a bidirectional byte copy. An unreachable child is 502.
- Client addresses: behind the proxy every request reaches Node from loopback. `coc-server` makes a random 256-bit secret per launch, starts the child with it in `COC_FRONT_SECRET` (plus its public address in `COC_FRONT_HOST`/`COC_FRONT_PORT`), and sends `X-Coc-Front: <secret>` on every proxied request and upgrade, after dropping any the client sent. Node's `clientAddress(req)` (`packages/coc/src/server/front.ts`) answers the last `X-Forwarded-For` entry only for a loopback connection with that secret, else the socket peer; every locality check (MCP loopback check, tailnet phone gate, WebSocket logging) uses it, and new ones must too, never `req.socket.remoteAddress`. Node removes the secret from its environment at start, so its children never see it. It reports the front's host and port (bind address, admin "Listening on", Dev Tunnel/SSH/tailnet ports, `ExecutionServer.url`); in-process loopback clients still call its own port. Any `--host`, wildcard included, is served.
- Lifecycle: the child leads its own process group (Unix), so a terminal Ctrl+C reaches it once, forwarded; SIGINT, SIGTERM and SIGHUP go to its group. On Windows Ctrl+C kills it. When the child exits, `coc-server` exits with its code (128 + signal on Unix). On Linux the child gets SIGTERM if `coc-server` dies (`PR_SET_PDEATHSIG`); elsewhere a killed `coc-server` leaves it running unless it watches a `--forward-stdin` pipe, whose end it sees when `coc-server` dies (the desktop's server does).
- Shipping: `build:native` also builds `coc-server.<triple>[.exe]` (`scripts/build-coc-server.mjs`; alone: `npm run build:coc-server`). The release `build-native` job tests the crate, runs the release binary's `--help` and uploads it; `stage-native-binaries.mjs` stages it under `prebuilt/<triple>/`; the desktop app unpacks it from the asar (`**/coc-native/prebuilt/*/coc-server.*`), and each desktop release job starts the packaged app's server through the packaged copy, as the app does (`scripts/smoke-packaged-coc-server.mjs`). The desktop builds are unsigned, like the other bundled executables. `findCocServerBinary()` (`src/coc-server.ts`) resolves `COC_SERVER_BIN`, the local build, then `prebuilt/<triple>/`, inside `app.asar.unpacked` when packaged.
- Tests: `tests/proxy.rs` drives the proxy against an in-process hyper upstream; `tests/lifecycle.rs` runs the binary with `tests/fixtures/fake-coc.cjs` as the child (skipped without `node`). The Connect conformance suite runs through it with `COC_CONFORMANCE_TARGET=rust-front` (`packages/coc/test/conformance/targets.ts`; needs this binary, or `COC_SERVER_BIN`, and `packages/coc/dist`; skipped with a reason otherwise). CI runs that in `coc-serve-smoke` on Linux.

## Build / test

- `npm run build -w packages/coc-native` — `tsc` only. Required before `coc` compiles.
- `npm run build:native -w packages/coc-native` — addon, bindings, symbols LSP, and the platform webview helper. It first checks out any `sdks/` submodule a clone or pull left empty (`scripts/submodules.mjs`); one checked out at another commit is left alone.
- `npm run ensure:native` — rebuilds when `rust/` is newer. Not part of `build`.
- `cargo test --manifest-path packages/coc-native/rust/Cargo.toml -p coc-base`
- `cargo test --manifest-path packages/coc-native/rust/Cargo.toml -p coc-native-core`
- `cargo test --manifest-path packages/coc-native/rust/Cargo.toml -p coc-symbols-lsp`
- `cargo test --manifest-path packages/coc-native/rust/Cargo.toml -p coc-server`
- `npm run test:run -w packages/coc-native` — binary-backed suites fail when the addon is not built. There is no skip.

## Cron

`rust/core/src/cron/` validates five-field cron expressions, finds the next firing minute and writes the dashboard summary for `ScheduleManager`, the schedule routes and the automation RPC. Synchronous. Timers, queueing and persistence stay in TypeScript. `coc-shared`'s `cron-utils.ts` keeps the TypeScript original for the browser.

- Pinned to that TypeScript: `rust/core/tests/fixtures/cron/golden.json` (from `generate-golden.cjs`, one Node child per `TZ`) covers validation messages, descriptions and next-fire times around every 2024–2026 DST transition in 18 zones. `packages/coc/test/server/schedule-cron-native-parity.test.ts` also compares the two live. Regenerate the golden after a deliberate change.
- Fields follow `parseInt`, and only a wrong field count throws. A zero step over a non-empty range (`*/0`) is rejected. The TypeScript never returned from it.
- `nextCronTime` replays `Date`'s setter sequence with ECMAScript local-time rules: a skipped wall time takes the offset before the transition, a repeated one its earlier instant. Do not "fix" the walk. The quirks are the contract.
- The wrapper passes `Intl`'s zone name on every call, so `process.env.TZ` changes apply. Rust resolves it in jiff's bundled tz database on every platform, never host zoneinfo. ICU may name a legacy alias (`Asia/Calcutta`), which the bundle also has. An unknown name is UTC.

## Messaging connector text

`rust/core/src/connector/` is the pure text logic of the Teams/WhatsApp bot glue: the Teams/WhatsApp command grammar (`parseMessagingCommand`), the spec tables and help layout, and WhatsApp's outbound/question layouts, chunker and `[global]` prefix. Synchronous. The TypeScript `TeamsBot`, transports, Trouter socket, MCP client, OAuth credential and Graph/IC3 stores live in `src/teams/` as glue over these rules; the `packages/coc-connector` package no longer exists.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/connector/golden.json` (from `generate-golden.cjs`, which reads the pre-port files from git) covers parsing per platform and fixed-channel flag, help under every formatter combination, and chunk lengths. `test/connector-boundary.test.ts` replays it through the wrapper, key presence included. Regenerate after a deliberate change.
- Patterns are the old `RegExp` sources run by `regress` over UTF-16, without its `i` flag: subjects are ASCII-lowercased instead, because `regress` folds U+017F/U+212A onto ASCII and non-unicode JavaScript does not. Trimming uses JavaScript's whitespace set (U+FEFF yes, U+0085 no). Chunk limits count UTF-16 code units.
- Help crosses as styled segments (`text`, `escape`, `strong`, `code`, with `escapeFallback` for the grouped command layout); the wrapper applies the caller's formatter functions in output order.

## Task queue scheduler

`rust/core/src/queue_scheduler/` makes forge `TaskQueueManager`'s scheduling decisions as pure functions over a queue of `QueueEntry` fields: insertion position (queue barriers, session continuations, the non-exclusive fast path, priority then FIFO), which item runs next for `peek`/`dequeue`, same-conversation dependency links on admission, cooldown deadlines, which chain takes a released repository gate, and which timed pauses and freezes expired. Synchronous. They are reachable from JavaScript only through `queue_state`'s stored order (below); no napi function takes a caller's projection of the queue. Timers, the executor and its concurrency limiters stay in TypeScript.

- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/queue_scheduler/golden.json` (from `generate-golden.cjs` over the pre-port forge build) holds each `scenarios.json` trace and every decision the old manager made while playing it, recorded by instrumenting its private methods. `core/tests/queue_scheduler.rs` replays the decisions against the pure functions and `test/queue-scheduler-boundary.test.ts` through the stored order (each recorded queue, running set and context loaded into a `NativeTaskQueueState`; a predecessor's recorded status is given to the queued or running task it names); forge's `test/queue/task-queue-scheduler-parity.test.ts` replays the traces end to end through `replay.cjs`. Add a scenario for every new scheduling rule.
- Numbers follow JavaScript: an unknown priority or a missing `createdAt` is `NaN`, and comparisons with `NaN` are false. Indexes are positions in the queue, markers included.

## Task queue state

`rust/core/src/queue_state/` holds forge `TaskQueueManager`'s scheduling state: the queue-wide and autopilot pauses and their deadlines, the cooldowns between tasks (setting and last task end per scope), drain mode, paused repositories and why each was paused (the caller's JSON, in `Map` order), the conversations running tasks (`taskStarted`/`taskEnded`) and unsettled executions (`beginExecution`/`endExecution`) own, the repository gates (`gates.rs`: per repository, the implement-plan chain it lets through, with the chain's PR progress as typed `RepoGate`/`PrGateProgress` records), the queue order and running set (`order.rs`, `QueueOrder`), and the history (`history.rs`, `QueueHistory`). One `NativeTaskQueueState` (`src/queue-state.ts`, handle `NativeTaskQueueStateHandle`) per manager. Synchronous. Mutators answer whether anything changed (gate mutators return the gate, or nothing when none matched) and the manager emits its events only then; sweeps decide and apply nothing. `restore(snapshot)` replaces the scheduling fields and keeps the gates, order, history and pause reasons; `reset()` clears everything but the history's cap and the pause reasons. The manager keeps the task objects, cooldown range validation (`RangeError`), events and admission rollback. The executor, its limiters and timers stay in TypeScript.

- The order stores each queued item's `QueueEntry` fields and status under a `u32` key, in queue order; the running set stores running tasks by id in start order (`Map` semantics: setting a running id replaces it in place). Keys, not ids, name queued items because the queue may hold two tasks with one id or a pause marker sharing a task's id; lookups by id (`findQueued`, kind `task`/`marker`/`any`) find the first. The manager maps keys to its task objects and re-syncs an item (`syncQueued`, `setRunning`) whenever it changes a field the scheduler reads: `updateTask`, freeze, admission, autopilot resume, dependency links, moves, start/retry/complete. The `*Queued` decisions (`pickQueued`, `sweepQueued`, `queuedTaskDelayUntil`, `skipQueuedTaskDelay`, `planQueuedAdmission`, `queuedGateSuccessor`) read the stored order and answer keys.
- The history stores each finished task's id and status (absent when not a string) under its own `u32` key, newest first; the manager maps keys to task objects. `configureHistory(keep, Number(maxHistorySize))` is set once and survives `reset()`; `addHistory` answers the new key and the keys trimmed off the oldest end as `history.length > maxHistorySize` then `slice(0, maxHistorySize)` did (`NaN` never trims; `0`, `null`, negative and fractional caps trim like `slice`; with `keepHistory` off nothing is added). Lookups by id (`findHistory`) find the newest entry. `getHistory()`, the per-status listings and `getStats()` counts read keys and counts from here, so a history task's id or status changes only through `updateTask` (`syncHistory`).
- A pick derives a waiting task's predecessor status from the order: the first queued task with that id, else the running one, else the newest history entry with that id when its status is `queued` or `running` (`historyStatuses()` lists them). Fields a caller writes straight onto a task object are not seen until the manager syncs that task; the executor rebinds a running task's `processId` that way, so the manager re-reads the running set before planning an admission, the only decision that reads it. A direct write to a queued task's or a history task's scheduling field is not seen; go through `updateTask`.
- Gates keep the manager's JavaScript object semantics because they are handed out and persisted as JSON: records cross as `RepoGateRecord` with `keys` (the object's own keys in order) and the wrapper rebuilds plain objects from them, so key order and a key assigned `undefined` survive. Updates merge like `Object.assign`: named keys are set or cleared, the chain and implement task never change, and a matching update counts as a change even when no value differs. Restore keeps a repository's `Map` position; re-activation goes last. Copies are deep: a caller's `commitShas` array is no longer shared with the stored gate. String-union fields (`taskKind`, `outcome`, `submissionStatus`) stay strings so persisted records restore as stored; unknown keys are dropped.
- Pause reasons cross as JSON text: the wrapper stringifies the value `pauseRepo` gets (the manager passes only a truthy one) and parses a fresh copy on every read, so persisted and `getStats()` shapes are `JSON.stringify`'s. A reason is recorded only when the pause is new and dropped only when a resume releases a paused repository.
- Pinned to the TypeScript it replaced: `rust/core/tests/fixtures/queue_state/golden.json`, `queue_gates/golden.json`, `queue_order/golden.json` and `queue_history/golden.json` (each from its `generate-golden.cjs` over the pre-port forge build) hold each `scenarios.json` trace with `getStats()`, the gates (keys and persisted JSON), the order, or the history and pause reasons the state must hold after every step. `queue_state` and `queue_gates` also hold every state or gate operation the old manager performed (before, operation, answer, after); `queue_order` holds every decision the old manager made over its per-call projection, with the order it would have stored; `queue_history` holds every change to the old history array and pause-reason `Map` (before, operation, after, with reachable statuses and status counts). `core/tests/queue_state.rs`, `queue_gates.rs`, `queue_order.rs`, `queue_history.rs` and `test/queue-state-boundary.test.ts`, `queue-gates-boundary.test.ts`, `queue-order-boundary.test.ts`, `queue-history-boundary.test.ts` replay them; forge's `test/queue/task-queue-state-parity.test.ts`, `task-queue-gates-parity.test.ts`, `task-queue-order-parity.test.ts` and `task-queue-history-parity.test.ts` replay the traces end to end, the last two also checking after every step that the stored order or history matches the task objects. Add a scenario for every new state rule.
- `src/queue-state.ts` refuses a binary whose handle lacks `addHistory` (`does not export the task queue state`).
- Collections keep JavaScript `Set`/`Map` insertion order. Quirks kept: one task ending frees its conversation even if another running task shares it; `reset()` leaves pause reasons in place, so `getStats()` still reports one and a later reason-less pause of that repository keeps it until a resume. A non-finite pause deadline is a manual pause.
