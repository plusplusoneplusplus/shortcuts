# Admin Config & Admin UI Styling

Covers the editable admin config registry in `packages/coc/` and the self-contained styling system for the admin route in the dashboard SPA. Load this when adding or modifying any admin-exposed configuration field or admin UI element.

## Config Spec (single source of truth)

Every config setting is declared once, at its config.yaml path, in
`packages/coc-native/rust/core/src/shared_helpers/config-registry.json`.
Rust owns defaults, admin validation, path-mutation plans, registry selection
and runtime flags. `shared-helper-types.mjs` generates `CONFIG_SPEC` trees
and config contracts for coc-native and coc-shared, including explicit
file/resolved type descriptors for structured and narrowed leaves. The
dashboard keeps its browser validators and walkers; server consumers use
coc-native's required capability.

- `CLIConfig` = `FileConfigOf<typeof CONFIG_SPEC>` (everything optional) and `ResolvedCLIConfig` = `ResolvedConfigOf<…>` (a leaf with a default, and any section holding one, is required). JSDoc for a setting lives on its spec property.
- `DEFAULT_CONFIG` = `buildSpecDefaults(CONFIG_SPEC)`; inside a section, a generically merged file-only leaf without a default stays present-as-undefined.
- The zod file schema, `ADMIN_SETTING_DEFINITIONS`, the file-only leaf lists and the source-tracked keys.

A leaf declares a value spec (`boolean` | `string` | `number` | `enum` | `custom`) and a resolved `default`, plus:

- `runtime` (`live` / `reloadable` / `restartRequired`): present means admin-editable. Those leaves, in registry order, become `ADMIN_SETTING_DEFINITIONS`; custom admin leaves identify a Rust validator and a browser validator.
- optional `absentFallback` — the value assumed when a partial config lacks the key, used for bootstrap-conservative flags whose resolved default is on
- optional `runtimeFlag` (a property name in `RuntimeDashboardConfig.features`), optional `customMerge` (a hand-written namespace descriptor owns resolution; file-only `customMerge` leaves are not source-tracked), optional `sourceTracked: false` for generically merged file-only leaves without a source badge, and optional `ui` metadata (tab/group/order/label/hint/badge/dependsOn/control/testId) for a settings-tab Features section; omitted `ui.tab` places the row on Features, `ui.tab: 'teams'` places it on Connectors → Teams (`#admin/messaging`), `ui.tab: 'browser'` on Admin → Browser (`#admin/browser`) and `ui.tab: 'sandboxes'` on Admin → Sandboxes (`#admin/sandboxes`), instead of a Configure sub-tab. `ui.control` is a toggle by default, or `select`, `textarea`, `text` (single-line, optional placeholder), `number` (optional `min`), `workspace` or `skill`; testIds use `toggle-`, `textarea-`, `input-` (text/number) or `select-`
- `ui.tab: 'server'` places a registry setting on Admin → Server. `serve.devTunnelPhonePortEnabled` defaults on and requires restart; off skips the dedicated phone listener and uses tunnel-wide tokens on the main port for Dev Tunnel pairing and renewal. Phones paired through a different port need to pair again.
- `ui.control: { type: 'textarea' }` renders a multiline string draft with the shared page-scoped Save/Cancel controls

Rows render by `ui.order` within a group (`getFeatureCardSettings`), with
registry order breaking ties. The browser imports coc-shared's generated
tree and contracts with its Node-free helpers. Server config consumers import
the native helpers; adapters retain original field references and apply Rust
mutation plans. The zod file schema, structural namespace merge, file loading
and persistence stay in `packages/coc`. Generated setting factories preserve
enum literals and explicit type narrowing without `const` type parameters.

### Derived Consumers

| Module | Role |
|--------|------|
| `server/admin/admin-config-fields.ts` | Maps definitions to `ADMIN_CONFIG_FIELDS` (validate/apply specs), consumed unchanged by the `PUT /api/admin/config` handler and `RuntimeConfigService` |
| `config/schema.ts` | Generates the whole zod file schema from `CONFIG_SPEC` leaves; `kind: 'custom'` leaves must register a file schema in `CUSTOM_FILE_SCHEMAS` (checked at module load). Cross-field rules stay in the `superRefine` |
| `config/namespace-registry.ts` | Merges every dotted key generically (`override ?? base ?? default`, admin leaves skip-undefined) and derives per-field `file`/`default` source by exact-key lookup (`getConfigValueAtPath`) |
| `config.ts` | Derives `TOP_LEVEL_CONFIG_SOURCE_KEYS` from `TOP_LEVEL_ADMIN_SETTING_KEYS` + `FILE_ONLY_TOP_LEVEL_LEAVES`; `mergeTopLevelScalars` resolves every top-level scalar generically (`override ?? base`, always written so optional scalars keep their present-as-undefined shape) |
| `server/config/runtime-config-handler.ts` | `buildRuntimeFeatures()` builds `RuntimeDashboardConfig.features` from all `runtimeFlag` definitions plus the hand-mapped non-admin `gitCommitLookupEnabled` |
| `AdminPanel.tsx` | Renders registry sections on AI & Execution, Chat, Sentinel, Appearance ("Interface features"), Integrations, Features, the Connectors → Teams page (below the connection card, in container and normal mode) the Admin → Browser page ("Browser features", below Desktop Preferences) and the Admin → Sandboxes page (`sandboxes.location`, `sandboxes.hostEnabled`, `sandboxes.maxSandboxes`, `sandboxes.maxPerRepo`, `sandboxes.repoLimits` textarea, `sandboxes.minFreeGb`, `sandboxes.maxBusy` (0 = half the CPUs, at least 1) and `sandboxes.minFreeMemoryGb` (default 2; the machine's room for default-placed project threads), `sandboxes.idleDays`, plus a live Disk space card from `SandboxService.GetSandboxCapacity`); one shared value map tracks edits, while section saves/cancels and Ctrl+S act only on that page's keys |
| `admin/FeatureSettingsCard.tsx` | `TabFeatureSettingsCard` presents one tab's registry rows (the Features tab included) grouped by `FEATURE_CARD_GROUPS`; `resolveFeatureBadge(def)` suppresses `'experimental'` when `def.default === true`, while `'restart'`/`'preview'` always render |
| `admin/adminSettingsSearch.tsx` | Sidebar settings search: see [Settings search](#settings-search) |
| `test/config/admin-setting-definitions.test.ts` | Generic contract tests over every definition (DEFAULT_CONFIG consistency, schema accept/reject, validate/apply round-trip, merge override, source tracking, runtime-flag exposure, UI metadata) |
| `test/config/config-spec.test.ts` | Spec-wide contracts: derived defaults, admin/file-only partition, generated schema for file-only leaves |

`RuntimeConfigService.setRuntimeAddress(host, port)` overlays the bound listening address onto in-memory `serve.host`/`serve.port` after the socket opens (called in `server/index.ts` post-`server.address()`), tagging those two source keys `'runtime'` — the third `ConfigFieldSource` value beside `'default'`/`'file'`. It touches neither disk nor the revision, so `GET /api/admin/config` reports the real port.

Both `ServerService.GetServer` (`Server.features`, `config_revision`, `bind_address`) and the `spaHtml` bootstrap use `buildRuntimeFeatures()`; the dashboard reads the live map with `api/runtimeConfig.ts` `fetchRuntimeConfig`. The HTML template embeds the map as `window.__DASHBOARD_CONFIG__.features` (JSON, `<`-escaped) and the SPA's `utils/config.ts` flattens it generically, so a flag needs no per-flag plumbing; client code reads it via `isFeatureEnabled('xyzEnabled')` or a typed accessor. `spaHtml` reads the RuntimeConfigService snapshot per page request, so live flag changes apply on the next browser reload with no restart.

### Adding a Setting

1. Add one leaf and any explicit type descriptor to the Rust registry. Set `runtime` for admin editing, `ui` for a settings-tab row and `runtimeFlag` for dashboard exposure. Custom validation needs matching Rust/browser rules and a `CUSTOM_FILE_SCHEMAS` entry in `config/schema.ts`. Run `npm run build:native:core -w packages/coc-native` to regenerate both trees and contracts.
2. For a `runtimeFlag`, add its name to `RuntimeDashboardConfig.features` in `packages/coc-shared/src/coc/contracts/admin.ts` (`AdminResolvedConfig`/`AdminConfigUpdate` absorb new keys via their index signatures).

Behavior-specific tests (what the flag gates) belong with the feature; the standard setting contract needs no new tests. Cross-field constraints belong in `CLIConfigSchema`/`validateConfigWithSchema()`; the admin write path re-validates the merged config before persisting, so admin updates and config-file loading reject the same invalid combinations.

## Queue Configuration Boundary

Queue execution never loads a config file itself. `packages/coc/src/server/queue/queue-runtime-config.ts` defines `QueueRuntimeConfig`, a narrow port of typed getters for the queue-owned settings:

| Getter | Backing config | Read at |
|--------|----------------|---------|
| `getDefaultTimeoutMs()` | `timeout` (seconds → ms) | execution start, when a task has no `config.timeoutMs` |
| `getDefaultIdleTimeoutMs()` | `idleTimeout` (seconds → ms) | execution start; unset falls back to `DEFAULT_AI_IDLE_TIMEOUT_MS` (1 h) |
| `getFollowUpSuggestions()` | `chat.followUpSuggestions` | chat-turn context build |
| `getAskUser()` | `chat.askUser` | chat-turn context build |
| `getSkillFolders()` | `skills.globalExtraFolders`, `skills.autoDetectDefaultFolders` | each `resolveSkillConfig` call |
| `getRalphFinalCheckPolicy()` | `ralph.finalCheck.maxGapFixLoops` | when a final check is scheduled |

`createExecutionServer` builds the port once with `createQueueRuntimeConfig(runtimeConfigService)` and threads it through `createQueueInfrastructure` → `MultiRepoQueueRouter` → `CLITaskExecutor` → `ExecutorRegistry` → chat executors, by identity. On `ChatBaseExecutor` the three chat settings are **accessors**, not fields, so all ten subclasses resolve them live at their existing call sites.

Rules:

- Do not call `loadConfigFile()` from the queue or executor graph. A no-argument call resolves `~/.coc/config.yaml`, which diverges from `options.configPath` and silently executes tasks against a different file than the admin surface shows.
- Do not pass `RuntimeConfigService` itself down — the port exists so persistence, revisions, listeners, and the admin APIs stay out of the queue.
- CLI-only and test composition roots pass `createFixedQueueRuntimeConfig({...})` (or `DEFAULT_QUEUE_RUNTIME_CONFIG`), which derives everything from explicit values plus `DEFAULT_CONFIG` and never touches disk. `CLITaskExecutorOptions.defaultTimeoutMs` / `defaultIdleTimeoutMs` / `followUpSuggestions` / `askUser` remain as direct options and are folded into a fixed adapter when no `queueConfig` is supplied; they are ignored when one is.
- Adding a queue-visible setting means one getter here plus its `CONFIG_SPEC` leaf — not a new startup capture or a new config read.

## Namespaced Config Merge & Source Tracking

Precedence is CLI flags > config file > defaults; the default process store backend is SQLite.

`packages/coc/src/config/namespace-registry.ts` registers namespaced merge and source tracking. `FILE_ONLY_TOP_LEVEL_LEAVES` / `FILE_ONLY_NAMESPACE_LEAVES` (`{ key, default, sourceTracked? }`) are derived from the `CONFIG_SPEC` leaves without `runtime` or `customMerge`; they merge generically and are source-tracked unless `sourceTracked: false` (e.g. `features.gitCommitLookup`, `monitoring.*`, `skills.*`).

Hand-written namespace descriptors remain only for genuinely structural sections — queue, models, logging, store — and `agentProviderRouting.auto` (`customMerge`).

## Feature Flags & Namespaces

**Work Items** (live): `workItems.hierarchy.enabled` (hierarchy board), `workItems.sync.enabled` (remote provider integration), `workItems.aiAuthoring.enabled` (AI-assisted authoring), `workItems.workflow.enabled` (durable Work Items/Goals workflow command center, off by default — gate new workflow behavior on it). Sync UI helpers treat provider integration as enabled only when both hierarchy and sync are true; provider credentials stay external and are not admin config fields.

**Canvas extension configuration:** `canvasExtensions.enabled` is a live, default-off admin setting on Features. Its description explicitly grants permission to run Node code from opened repositories, the user extension directory and conversation-owned generated packages. Isolated HOME and desktop guests are not filesystem/network sandboxes. The shared registry supplies file validation, merge/source tracking and the AdminPanel save key.

**Plugins configuration:** `plugins.enabled` is a live, default-on admin setting on Features. Admin → Plugins (`#admin/plugins`, `admin/plugins/PluginsPanel`) manages the store: Installed (global on/off per plugin, update, remove, auto-update, check for updates), Marketplaces (add `owner/repo` or URL, refresh, remove with its plugins) and Browse (search, install after a trust confirmation); it shows a turn-it-on note while the server has plugins off. Project settings has a per-project Default/On/Off row per plugin (`projects-shell/ProjectPluginRows`), and the chat composer shows a Plugins chip (`chat/ChatPluginsButton`, Claude and Copilot chats only) with per-chat Default/On/Off overrides that apply from the next message. A 6-hourly background job (`plugins:update-check`) checks for updates and installs them for plugins with auto-update on. All of it runs over `coc.v1.ExtensionService` (dashboard `admin/plugins/pluginsApi.ts`). The flag gates every ExtensionService call and, read per turn through `QueueRuntimeConfig.getPlugins()`, whether chat turns send CoC plugin folders; the `coc plugin` CLI works on the same `<dataDir>/plugins/` store directly.

`plugins.unifiedSkills` is a live, default-on setting. When `plugins.enabled` and unified resolution are on, chat skill resolution places project skill roots first, enabled plugin `skills/` folders next, and the built-in `global@coc` skill sources last. Project, plugin and Global name collisions keep the highest-precedence skill; shadowed names are reported and added to the provider deny-list. Global is a virtual built-in plugin with chat/project/global enablement, but no plugin directory or on-disk data move. Its sources remain `~/.coc/skills`, bundled skills, configured global extra folders and OneDrive/CloudStorage folders. Remote project sandboxes receive a 4 MB-bounded snapshot of enabled plugins and Global skills; the host installs pinned GitHub sources in the sandbox data folder and uses the origin's Global settings instead of its own. With unified resolution off, the existing folder stack and behavior remain unchanged.

For remote sandbox snapshots, unreadable auto-detected OneDrive skills are skipped with a warning in the start result and thread status. Configured extra folders, the Global skills directory, bundled skills and plugins remain fail-closed. Placeholder flags are checked before reading snapshot files or entering directories; this does not change source files or settings.

**Top-level namespaces:** `pullRequests.enabled` under Admin -> Configure -> Features. `dreams.enabled` is off by default. `browserControl.enabled` is live and defaults off; its `browserControlEnabled` runtime flag gates tool registration, settings discovery, desktop slash commands/pills and the broker. The enabled tool follows normal per-repo preferences. Live `browserControl.framesEnabled` defaults on and requires browser control; `browserFrameControlEnabled` exposes the owning server's frame policy, independently for clones. It gates automatic bounded cross-origin frame inclusion, explicit contexts and frame-owned input in both desktop engines. Live `browserControl.richPasteEnabled` (runtime flag `browserRichPasteEnabled`) defaults on and requires frame control. Live `browserControl.backgroundEnabled` (runtime flag `browserBackgroundControlEnabled`) defaults on and requires browser control; it keeps a desktop window serving browser commands for workspaces with an active control turn after the window switches to another workspace. Live `browserControl.navigationApprovalEnabled` (runtime flag `browserNavigationApprovalEnabled`) defaults on and requires browser control; off allows every site without prompts ([tools](llm-tools.md)). Live `browserControl.cursorOverlayEnabled` (runtime flag `browserCursorOverlayEnabled`) defaults on and requires browser control; it draws the AI cursor and action effects inside controlled tabs ([desktop](spa/shell.md)). Live `browserControl.serverBrowserEnabled` (runtime flag `serverBrowserEnabled`) defaults off and requires browser control; chats on that server then use its own headless Chromium for local pages ([tools](llm-tools.md#server-browser)). Trigger infrastructure (PR CI auto-fix monitors) has no setting and is always wired at startup; monitors arm only on explicit per-PR authorization. `effortLevels.enabled` is live and on by default; off replaces the effort-tier composer with separate model and reasoning-effort controls.

**Browser annotation policy:** `browserControl.annotationEnabled` is live and
defaults on, exposing `browserAnnotationEnabled` in the owning server's runtime
features. Its Admin -> Browser registry row participates in page-scoped Save/Cancel
independently of `browserControl.enabled`; human annotation does not require AI
browser control. The registry derives validation, merge and source tracking.

**Dreams:** `dreams.enabled` is the global gate and each workspace must also opt in via `PerRepoPreferences.dreams.enabled`. Admin -> Knowledge -> Dreams renders `dreams.enabled`, the restart-required `dreams.idleCheckIntervalMs`, and idle-run defaults `dreams.provider`/`dreams.model`/`dreams.timeoutMs` (interval and timeout entered in minutes, persisted as milliseconds; a value under 1 minute shows an inline error and keeps Save disabled). Save writes only the fields that changed, so untouched defaults never land in config.yaml. Config-file-only knobs: `dreams.minIdleMs`, `dreams.confidenceThreshold`, `dreams.maxCandidates`, `dreams.conversationLimit`.

**`features.*` flags.** Bootstrap-conservative `absentFallback` makes partial configs read some on-by-default flags such as `chatStyleSelector` as off. Flags without `absentFallback` resolve an absent key to their `default`, so a fresh install gets them on.

| Flag | Default | Gates |
|------|---------|-------|
| `diffFilePicker` | on | Searchable changed-file picker on multi-file diff header paths (Unified/Split banners, `FileDiffPanel`); live, explicit false restores passive paths |
| `diffContentSearch` | off | Live opt-in for multi-file review content search; runtime `diffContentSearchEnabled`, under Appearance → Editors & Files |
| `quickAskSidenotes` | on | Quick Ask side-note endpoints (per-process one-shot AI lookups on assistant turns); SPA rendering also needs the compile-time `QUICK_ASK_SIDENOTES` flag |
| `commitChatLens` | on | Desktop review-chat lens on commit and PR chat surfaces |
| `commitChatLensDormantMode` | `'ghost'` | Enum `'ghost'` \| `'pill'` — how the lens recedes on pointer-out |
| `scopeSwitcher` | on | One segmented scope switcher replacing the My Work / My Life toggles and workspace chip |
| `pinnedScopes` | on | Needs `scopeSwitcher`; pinned repo / repo-group segments in the scope switcher, persisted as the global `pinnedScopes` preference |
| `explorerDelete` | on | Experimental live owning-server gate for confirmed permanent single-entry Explorer deletion; Appearance setting, runtime `explorerDeleteEnabled`; absent partial-config keys are on, explicit `false` disables; remote owners that omit the runtime flag stay off |
| `htmlPageTab` | on | Desktop only: local `.html`/`.htm` chat links open as a rendered page tab (Electron `WebContentsView`) in the right panel; off, web SPA, remote workspaces, or missing files use the source viewer |
| `chatFolders` | off | User-created chat folders in the chat list (tree section, drag/context-menu filing); gates UI only — the ProjectService chat-folder RPCs and the schema-29 migration ship regardless |
| `repoGroupAggregatedChats` | off | A repo group's Workspace chat list also shows every eligible member-repo chat with a muted repo prefix; gates UI only — the read-only project chat feed (ChatService `ListChats` by project) ships regardless |
| `singleRowShell` | off | Moves shell controls plus `+ New` into the global header |
| `teamsBridgeObservability` | off | Normal Teams channel-bridge connection history collection and inspection, independent of the container relay |
| `teamsAiAnswerRelay` | on | Admin -> Connectors -> Teams exposes the live relay opt-out beside bridge observability and message reaction. Missing settings resolve on; explicit false stops answer relay and thread reply polling without restart/reconnect. A connected normal bridge saves per-workspace receipts and relays completed Ask answers or safe terminal notices for new requests to their captured original threads; connectivity, Trouter, Likes and observability remain independent |
| `teamsMessageReaction` | off | Live Teams channel message Like attempts before routing, independent of answer relay and bridge observability |
| `teamsIc3OwnCommands` | off | Native Azure CLI own-user `@coc <prompt>` launcher; configured under Connectors -> Teams |
| `botManagedConversations` | off | Live integration-control identification gate, independent of AI provider, Teams relay, and bridge observability; runtime capability `botManagedConversationsEnabled` |
| `toolScriptingMcp` | on | Live MCP access for chat and owner-bound tool scripts; absent is on, explicit `false` disables. Requires `features.toolScripting`; Admin → Features places the dependent toggle beside Tool scripting. Workspace allowlists and approval policy remain enforced |
| `chatStyleSelector` | on | Chat Style chip (below) |
| `defaultChatStyle` | `default` | Enum (`default`\|`human`\|`direct`\|`terse`\|`structured`); style new conversations start on (below) |
| `chatProviderSwitching` | off | Concrete provider changes between idle Ask/Autopilot follow-up turns (below) |
| `autoAgentProviderRouting` | off | Auto provider routing; edited from Admin -> AI Provider |

### Resolved-thread archive

`chat.resolvedThreadArchive.enabled` (default **off** while the feature is in development; the setting text says so) and `chat.resolvedThreadArchive.days`
(integer ≥ 1, default 30) are live settings on Admin → Configure → Chat (Chat Interface
group; the days row depends on the toggle). The [resolved-thread archiver](llm-tools.md#resolved-thread-archiver)
reads both at the start of every run, so a change applies to the next run without a restart;
off makes each run a no-op.


### Chat styles

`features.chatStyleSelector` (Admin -> Configure -> Chat -> Features, live,
`absentFallback` false, runtime flag `chatStyleSelectorEnabled`) gates style selection
and injection. Styles affect presentation only, never provider, model, effort,
tools or permissions. Initial Ask, Autopilot, note-chat and commit-chat turns inject
non-default styles. Ralph, task generation, note creation,
resolve-comments, replication, Dreams and workflows remain excluded from initial injection;
non-Ralph follow-ups use the shared follow-up executor.

`chat-style-prompt.ts` resolves built-ins and live admin prompt overrides. Like mode
directives, a stable native follow-up skips an unchanged block. A missing execution
marker, history rebuild/provider switch, style/prompt change, or completed manual/automatic
CoC compaction restores it. Mode and style share transcript/metadata compaction detection;
invisible provider-side compaction supplies neither signal.

Admission records `metadata.chatStyle` and carries the accepted selection through
queued/pending messages. The executor rechecks the live gate and compaction at execution,
then prefixes the outgoing user turn once. An enqueued follow-up's accepted index is
predicted the way stores allocate it (past the highest `turnIndex`, so gaps are safe), and
`updateTurnContent` addresses turns by `turnIndex`, never array position. Successful delivery
decorates the exact stored turn (a missing accepted user turn fails the turn) and records `metadata.chatStyleContext`: style, resolved block, accepted turn index,
observed transcript boundary and injection time, independently of later selector changes.
Initial lifecycle seeds this context after successful execution. Style changes buffer
rather than steer in-flight output.

`Default` emits no block or reset instruction, even after compaction; it remains a
recorded selection. Disabled injection emits nothing. Style instructions stay out of
the active system prefix and use existing model turns and provider/session ownership.

`features.defaultChatStyle` (same card, shown under the Chat style selector toggle via `dependsOn`, live, runtime flag `defaultChatStyle`) picks which style new conversations start on. It is server-wide — there is no per-workspace or per-user override. `default` keeps the historical behavior of adding no style instruction.

The setting is both a SPA seed and a server-side fallback, so an API caller or an older client that sends no `chatStyle` at all still gets it:

- Composers seed their chip from `getDefaultChatStyle()` (`utils/config.ts`) at mount, so an admin change never yanks the chip out from under a composer the user has already touched.
- Queue validation (`queue-shared.ts`) leaves an omitted `chatStyle` **off** the payload rather than writing `'default'` into it — absent has to stay distinguishable from an explicit Default pick. `ProcessLifecycleRunner.resolveNewChatStyle` then applies `getDefaultChatStyle()` from the executor runtime.
- Follow-ups pass the value into `normalizeFollowUpInput(body, provider, defaultChatStyle)`.
- An explicit `chatStyle: 'default'` always wins and injects nothing.

First-turn injection depends on the resolved non-default block, not comparison with
the configured default; a server default of Direct injects on the initial turn.

`features.chatProviderSwitching` (Admin -> Configure -> Chat -> Features, live, default off, runtime flag `chatProviderSwitchingEnabled`) gates concrete provider changes between idle Ask/Autopilot follow-up turns. The follow-up REST route reads the flag live and rejects cross-provider requests while it is off. The dashboard resolves the capability from the server that owns the conversation; an absent flag on an older remote server means unsupported.

### IC3 own-command configuration

`features.teamsIc3OwnCommands` (default off) enables the independent native Azure CLI
[Ask launcher](server-architecture.md#ic3-own-command-launcher). Mentions and reactions
use the live `teamsRouting.workspaceId` on the owning server; a missing workspace blocks both.
The selector labels groups and excludes other virtual scopes.
The Teams connection card's `ic3Region` in `teams-messaging.json` supplies
the shared explicit `amer`, `emea` or `apac` region for IC3 operations. Saving a
region change restarts own-command reads; an unset region blocks connection.
Own-user mentions share one Ask conversation per account, Teams chat and workspace,
returning each request's answer to its source chat. Interactive questions stay in the dashboard.

### Teams reaction delegation configuration

`features.teamsReactionDelegation` defaults off. The admin registry persists its
live `teamsReactionDelegation.dispatcherSkill`, empty by default. File and merged admin
validation require the dispatcher skill when enabled; the shared workspace supplies the
target. Disabled drafts may be incomplete.
Workspace IDs exclude
remote selectors, and dispatcher values identify a skill by name, not a path.
The strict namespace accepts neither permission/source selectors nor provider/model
overrides. Connections -> Teams presents one registry group with the experimental
toggle and dispatcher skill selector. The shared workspace selector is independent of
the feature toggles.
`AdminSkillSelect`
uses ordinary workspace skill listing and filters workspace/global disabled names.
`adminWorkspaceSkills.ts` checks repo/group registration and enabled skills on the
selected Admin server; enabled UI saves re-read these before persisting. Failures
preserve drafts; disabled drafts remain saveable without live lookups. Late skill
results cannot cross workspace/machine changes. The server's independent reaction
runtime observes this live configuration. Connections identifies dispatcher
refusal/Crossmark reporting, server-account GitHub approval verification before
Checkmark, unverified other positive claims and links to the bound local dashboard.
`messaging/teams-reaction-dispatcher.ts` provides uncached dispatch-time binding
resolution through `resolveSkillConfig` strict mode and Forge's skill reader.
It verifies an existing local execution root, normal source precedence and both
disabled-name sets. Repo groups execute in their own root, inheriting live members'
`.github/skills` in membership order before global sources. It rejects unreadable
group membership or policy and missing/empty selected skill
instructions. An invalid higher-priority dispatcher cannot fall through to another
copy. Admission must invoke it with current configuration and cancellation.

### Teams outbound compliance configuration

`features.teamsOutboundCompliance` defaults off; `teamsOutboundCompliance.prompt`
defaults to an empty string. Both are server-wide, live admin registry settings.
Connections -> Teams renders the toggle in one Outbound compliance group; the
multiline decision prompt uses `dependsOn` and appears once the toggle is on, keeping
any hidden draft unchanged. File and merged admin validation require a nonblank
prompt when enabled, preserving disabled drafts and the exact saved policy text.
The prompt shows an inline alert for enabled blank drafts, associated through
`aria-invalid` and `aria-describedby`; its help explains fail-closed Teams delivery
and CoC reporting. Validation or save errors retain pending edits and use the
existing error toast and Save/Cancel controls. The prompt stays in admin
configuration, outside dashboard runtime feature flags.

## Copilot One-Shot Transport

Admin → Configure → AI & Execution exposes `copilot.transformTransport` as SDK / Direct HTTP. The default is `direct`; changes require a server restart. The setting applies to `transform()` consumers such as System One, titles and PR ranking. Agent conversations use the SDK. Direct HTTP reads the Copilot CLI's selected credentials automatically; tokens and credential-source controls stay outside Admin configuration. See [SDK wrapper](sdk-wrapper.md#cli-credentials) for authentication and lifecycle.

## AI Provider Routing

`defaultProvider` is a top-level concrete fallback key accepting only `copilot`, `codex`, or `claude`, used for provider-omitted flows while Auto routing is off. Individual chat payloads can still set `payload.provider`, and follow-ups continue with the provider recorded on the original process.

`features.autoAgentProviderRouting` is the sole user-controlled Auto enablement switch. When true, provider-omitted new chats, tasks, and API-created work route through `agentProviderRouting.auto`; explicit provider selections still win. The Auto profile defaults to the ordered chain `claude -> codex -> copilot` with normal thresholds `33/33/10`, matching weekly-guard thresholds, and fallback `copilot`. Admin -> AI Provider -> Provider routing holds the Auto enable toggle, ordered rule editor, fallback selector, weekly-guard help text, and current-selection preview; Admin -> Configure -> Features does not expose a second Auto toggle.

## Skills Folder Sources

Two skill-source settings live in the non-admin `skills` config namespace, surfaced through the Skills Config API/UI rather than the Features card:

- `skills.globalExtraFolders: string[]` (default `[]`) — read-only global skill-source folders applied to all workspaces. Entries are absolute or `~`-prefixed paths; malformed/relative/empty entries are skipped, not fatal. CoC never installs or deletes into them.
- `skills.autoDetectDefaultFolders: boolean` (default `true`) — auto-detection of OneDrive/CloudStorage skill folders. Every Windows-style root (`~/OneDrive`, `~/OneDrive - Microsoft`) and macOS root (`~/Library/CloudStorage/OneDrive-*`) is probed at `.github/skills`, then `skills`.

Adding a `skills.*` field is one `CONFIG_SPEC` leaf (array leaves are `custom` with a `CUSTOM_FILE_SCHEMAS` entry); keep it `sourceTracked: false` like its siblings.

**Persistence split.** Global disabled skills live in `preferences.json` (`globalDisabledSkills`); the two folder settings live in the config file. ExtensionService (`skills/skill-ops.ts`) writes both: `global_setting` on a skill, SKILL_FOLDER install/delete, empty id + `auto_detect`. The managed global skills directory (`dataDir/skills`, normally `~/.coc/skills`) is a fixed, non-configurable install target.

**Resolution order** — repo -> managed-global -> global-extra -> per-repo-extra -> auto-detected -> bundled — has three consumers that must stay identical:

- `resolveSkillConfig(...)` in `server/executors/skill-config-resolver.ts` — execution-time existence-filtered ordered `skillDirectories[]`. Reads `skills` config through the queue-executor bridge (config file is the single source of truth).
- `resolveEffectiveSkillPaths(...)` (same file) — read-only diagnostic behind ExtensionService `ListExtensions` of kind SKILL_FOLDER; keeps declared-but-missing sources so the UI can explain them (auto-detected folders surface only when their OneDrive root exists).
- `loadSkillsForWorkspace(...)` in `server/skills/skill-handler.ts` — UI listing behind ExtensionService `ListExtensions` of kind SKILL with a `repo_id`; tags configured-folder skills `source: 'global-extra-folder'`, loads both OneDrive conventions from the shared helper, and applies the same folder settings to list, cache refresh, file, and detail reads. Lists omit each SKILL.md body; UIs load it with `GetExtension` when a skill is opened. Repo lists read through `getCachedWorkspaceSkills` (60 s stale-while-revalidate, scoped by installation data directory, workspace id and repository root). Concurrent cold loads share one scan only within that scope; equal ids on separate servers or rebound roots stay independent. Folder reads use async `readInstalledSkills`, so a slow folder never blocks the event loop. Folder-source config writes clear cached workspace skill lists.

See [rest-api.md](rest-api.md) for the endpoints and [spa/top-bar-and-admin.md](spa/top-bar-and-admin.md) for the Skills Config panel UI.

The dashboard uses the classic Workspace layout. Appearance settings include
no layout-mode picker; preference reads strip retired layout-mode keys silently.

## Admin UI Styling

The admin route uses a self-contained design system in `packages/coc-dashboard/src/react/admin/admin-redesign.css`, imported once at the top of `AdminPanel.tsx` so esbuild bundles it into the SPA CSS. Every selector is scoped under the `.admin-redesign` root class wrapping the admin page, so styles never leak to other dashboard surfaces; light/dark themes ride the existing `<html data-theme="…">` attribute. Do not use Tailwind utilities or inline `bg-*`/`text-*` classes for admin-only UI — extend `admin-redesign.css`.

### Layout Invariants

The page is a two-column shell (`.ar-shell` grid: `var(--ar-sidebar-w)` + `1fr`) mounted inside `AdminDialog`, which supplies the definite height. `.admin-redesign` (on `#view-admin`, `data-testid="admin-scroll-container"`) and `.ar-shell` are `height: 100%; min-height: 0; overflow: hidden`, so the page never scrolls as a whole.

- `.ar-main` is the **single scroll region** (`min-height: 0; height: 100%; overflow-y: auto`); the sticky `.ar-topbar` pins to its top and `.ar-page` flows underneath.
- `.ar-sidebar` fills the grid row and scrolls only internally. It must not be sticky and must not use `100vh` — either breaks inside `AdminDialog`.
- **Responsive rules are container queries, never media queries.** The shell only renders inside `AdminDialog`, capped near 1100px however wide the window is, so a viewport `@media` would not fire even when the shell is narrow. Containers: `ar-shell` on the root (sidebar collapse, `.ar-row` stacking) and `ar-main` on `.ar-main` (the `.aip-*` grids and toolbars — the shell minus the 248px sidebar, hence 660px/600px thresholds). `admin-redesign.css` must contain no `@media`; `AdminPanel-responsive.test.ts` asserts that.

### Navigation

Sidebar tabs are `.ar-nav-item` buttons grouped by user task: Configure (settings entry, AI Provider, Browser, Sandboxes, Servers; Browser shows everywhere because its feature card is server config), Knowledge, Connections, Operations, Developer / Internals. Connections has separate Teams (`admin/messaging`) and WhatsApp (`admin/whatsapp`) rows. The nav mixes admin sections (`admin-tab-*` testids), promoted settings sections (`settings-subtab-*` testids), and embedded tool routes (`skills-toggle`, `logs-toggle`, `stats-toggle`, `servers-toggle`). Under `@container ar-shell (max-width: 600px)` the sidebar is replaced by a grouped `.ar-mobile-tab-select`.

The `settings` section promotes `ai`, `chat`, `appearance`, `editors`, `features`, `integrations`, `providers`, and `advanced` from `SETTINGS_SUBTABS` in `adminNavigation.ts`.

**Placement rule.** Admin → Browser owns every browser-related control, including browser-specific UI toggles. Otherwise Appearance owns every UI-only control: presentation, layout, display, navigation and editor-UI preferences, plus feature toggles that only change interface behavior. Operational, auth, transport, security, AI-behavior and response-style settings stay on their domain tab, even when they surface in the UI; product module toggles (My Work, Terminal, PR tab, …) stay on Features. Notes and the panel Settings tab have no availability setting. Every control renders on exactly one page. A `ui.hint` says in plain words what the setting does and never states its default (a contract test rejects "enabled/disabled by default"); registry rows show a `default: on/off` chip (`describeFeatureDefault`) while the value differs from the default.

### Settings search

The Admin sidebar has a "Search settings" box (`/` focuses it; Esc clears it; a narrow layout shows it in the topbar). A non-blank query replaces the page with every Configure section, the Server runtime cards, the Browser, Sandboxes and Teams registry cards, and the Dreams card, each under a section label, inside `AdminSettingsSearchProvider`. Each `AdminRow` reads the terms from context and renders only when its name, hint, `keywords` (registry rows pass label, hint, group heading and config key) and section label contain every term at the start of a word ("port" finds "Listening on" via its keywords, never "transport"); matches are highlighted. Results are the cards' real controls with their own Save/Cancel, and Ctrl+S saves every dirty card, including the server display name. CSS (`:has(.ar-row)`) hides cards, groups and sections left without a row. Clicking a sidebar item clears the search. A new setting rendered through `AdminRow` on one of those pages is searchable with no extra wiring; Providers, Advanced and the AI Provider page are not searched.

Appearance has a section jump bar (`AppearanceSectionNav`, `APPEARANCE_SECTIONS` in `configSettingsCards.tsx`) and two cards with separate save flows:

- **Appearance & Navigation** (`AppearanceCard`, `useAdminPreferencesForm`) — Theme & Layout (theme, repos sidebar, task card density, history grouping), Chat Display (`showReportIntent`, `toolCompactness`, inline HTML previews), Prompt Input (ghost text). Saves global preferences, then the config-backed `taskCardDensity`/`historyGrouping`/`showReportIntent`/`toolCompactness` in one `updateConfig`.
- **Interface features** (registry `ui.tab: 'appearance'`) — Layout & Navigation (`uiGeneral`: Vim navigation, scope switcher, pinned scopes, Scheduled slide, collapsed-sidebar rows, scheduler hint), Chat Interface (`uiChat`: composer word hint, chat folders, repo-group aggregated chats, review chat lens + dormant mode), Editors & Files (`editorFiles`: explorer editor tabs, Markdown panel preview, panel tab reordering, diff header file picker, diff content search, diff engine toggle, Explorer deletion). Group divs carry `id="<tab>-group-<groupId>"`.

The Browser page (`#admin/browser`) has a section jump bar (`BrowserSectionNav`, `getBrowserSections` in `DesktopBrowserPreferences.tsx`) and three cards. **Desktop Preferences** groups Engine (default engine), Profiles & sign-ins (per-engine confirmed data clearing, WebView2 runtime link) and History (recording); it saves immediately over the desktop bridge to installation-wide desktop data, never server config or workspace preferences, and outside the desktop app renders a "Desktop only" availability notice instead of controls. **Browser features** (registry `ui.tab: 'browser'`, shown after the config loads, own Save/Cancel; Ctrl+S on the page saves only these keys) groups AI Browser Control (`browserAutomation`: `browserControl.enabled`, `.framesEnabled`, `.richPasteEnabled`, `.backgroundEnabled`, `.navigationApprovalEnabled`, `.cursorOverlayEnabled`, `.serverBrowserEnabled`, `features.sensitiveInput`) and Pages & Previews (`browserPages`). **Always-allowed sites** (`BrowserApprovedSites.tsx`, Global) uses the selected Admin server for listing, manual addition and removal (the SERVER setting `browser.approvedSites`, read and replaced whole over SettingService; `api/integrations.ts` `browserSitesApi`).

Manual additions check the URL in the dashboard, append its site and write the whole list; the server validates every entry again and stores canonical sites. The dashboard uses coc-shared's browser approval helpers with `tldts`; the server uses Rust `shared_helpers/browser.rs` with the bundled public-suffix list. Parity tests cover canonical root-domain/private-suffix or exact-IP scope, HTTP(S), all ports/paths. Invalid, credential-bearing, wildcard, public-suffix and approval-exempt local entries are rejected. Canonical duplicates return `added: false`; failed writes retain the input. Inline HTML previews (chat iframes) and link handlers are not browser settings and stay on Appearance and Integrations.

There is no Editors tab (its only setting, arXiv paste ingest, was removed); editor UI toggles live on Appearance. The Chat tab hosts the Chat card (follow-up suggestions, ask-user), the Chat Style card (`ChatStyleSettingsCard`, shown only while `features.chatStyleSelector` is on; the composer's "Configure styles…" links to `#admin/settings/chat`) and the chat registry card (Quick Ask, style selector, provider switching, usage-limit auto-retry); each card keeps its own Save/Cancel and Ctrl+S saves every dirty card on the visible tab. Selection defaults to `ai` and syncs with `#admin/settings/<sub>`; the default collapses to `#admin/settings`. Tests touching non-`ai` cards navigate via `gotoSettingsSubTab(...)`. The Providers tab shows `AccountsSection` (`admin/accounts/`: GitHub and Azure DevOps accounts per host with Default/Remove, GitHub device-code sign-in or token, Azure CLI connect and `az login` device code, owner/org rules card) above `ProviderTokensSection` (Azure DevOps org URL, Tavily key; SERVER settings `integrations.adoOrgUrl` and write-only `integrations.tavilyApiKey` with read-only `integrations.hasTavilyApiKey`; the key is never read back). Project settings > General has per-host account pickers (`ProjectAccountRows`, saved on the owning server as project bindings: the PROJECT setting `accounts.bindings.<host>`).

### Retired Sentinel settings

Sentinel is retired: there is no Sentinel settings tab, and `sentinel.enabled` plus
every `features.sentinel*` toggle (dependencies, categories, external references,
Coda, Refrains, PR outcome wake, follow-up and remote results, date/time overtures,
desktop mirror, result cards) are gone from the registry. Saved values in old config
files are ignored, and `Server.features` advertises no Sentinel capability signals.

### Keyboard saving

`useAdminSaveShortcut` suppresses browser Save and invokes dirty, idle draft-card targets. `AdminPanel` supplies the visible Settings section and registry cards, Server display name, or embedded Dreams config. `AIProviderPage` owns routing-card shortcuts only on its routing subtab; the mounted effort-tier editor owns its selected provider's draft. The mounted Global System Prompt editor owns the Prompts target. Provider credentials suppress browser Save without bulk writes.

Server name compares trimmed drafts with the committed snapshot; blank clears the override with `null`. `useServerRuntime` synchronously locks Save, Enter, and Ctrl/Cmd+S together. Failed saves retain drafts and visible toast errors; success consumes the update response without rehydrating unrelated cards, and edits made during a request stay pending. Global prompt Save/Clear and effort-tier saves also share synchronous in-flight guards.

Advanced/read-only views, immediate-save Browser/link/Skills controls, and per-item operations (Data, Database rows, prompt templates, credentials, server connections, container agents, and messaging connect/re-pair controls) stay outside bulk shortcut saving. Restart, rebuild, Clear, Reset, SDK install, and query actions are never shortcut targets.

### Primitives for New Admin UI

- **Section cards:** `<SettingsCard title description badge dirty saving onSave onCancel data-testid>` renders `.ar-card`.
- **Settings rows:** local `AdminRow`, `AdminToggle`, `AdminSeg`, `AdminInputSuffix`, `SourceBadge` helpers at the bottom of `AdminPanel.tsx`; they preserve the `data-testid`s and `id`s tests rely on.
- **Free-form sections:** `.ar-section`, `.ar-section-head`, plus `.ar-input`, `.ar-select`, `.ar-btn(-primary|-secondary|-ghost|-danger[-outline])`, `.ar-pill`, `.ar-badge`, `.ar-pre`, `.ar-code`, `.ar-mono`.
- **Feature groups:** Registry controls sit in `.ar-feature-group` with an `.ar-feature-group-head` heading. `FEATURE_CARD_GROUPS` supplies shared, Appearance (`uiGeneral`, `uiChat`, `editorFiles`), Browser (`browserAutomation`, `browserPages`) and Sentinel-specific headings; per-tab cards show headings when multiple groups are present.
- **AI Provider page:** content lives in `AIProviderPage.tsx` with an `ar-subtab-row` bar — Provider routing (summary grid, routing table, feature-gated Auto editor/preview) and Model catalog (lazy `ProviderModelsSection` + `ProviderEffortTiersSection`). Styles are `aip-*` classes.
- **New top-level tabs:** add to `AdminSubTab`, `TAB_LABELS`, `TAB_ICONS`, `TAB_DESCRIPTIONS`, then place the destination in `navGroups` in `AdminPanel.tsx`.
