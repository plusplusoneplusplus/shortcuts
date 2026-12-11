/**
 * CONFIG_SPEC — the single source of truth for CoC configuration.
 *
 * Each setting is declared ONCE here, at its config.yaml path. Everything else
 * is derived from this tree:
 *   - CLIConfig / ResolvedCLIConfig types and DEFAULT_CONFIG    (config.ts)
 *   - the config-file zod schema                                (config/schema.ts)
 *   - ADMIN_SETTING_DEFINITIONS: leaves with `runtime` set      (config/admin-setting-definitions.ts)
 *     → PUT /api/admin/config validation + merge, runtime dashboard flags,
 *       the admin Features card UI
 *   - resolved-config merge + per-field source tracking         (config/namespace-registry.ts)
 *
 * To add a setting: add ONE leaf below. Give it `runtime` to make it
 * admin-editable, `ui` to surface it on the admin Features card, and
 * `runtimeFlag` to expose it to the dashboard SPA (then also add the flag to
 * RuntimeDashboardConfig.features in coc-client/src/contracts/admin.ts).
 *
 * `absentFallback` overrides encode bootstrap-conservative reads: these flags
 * read as off/legacy when a partial config lacks them, even though the
 * resolved default is on. Resolved configs always carry every field, so the
 * fallbacks only matter for partial configs (tests, legacy snapshots).
 *
 * This module must stay free of Node and zod imports — it is bundled into the
 * dashboard SPA client.
 */

import { CHAT_STYLES } from '../contracts/common';
import {
    normalizeChatStylePromptOverrides,
    validateChatStylePromptOverrides,
    type ChatStylePromptOverrides,
} from '../chat-style-prompts';
import type {
    AutoProviderRoutingConfig,
    LoggingConfig,
    ProviderModelSettings,
    ResolvedAutoProviderRoutingConfig,
} from './config-types';
import { bool, custom, enumOf, num, setting, str, typed } from './setting-spec';

/**
 * Bundled skills that `coc serve` auto-installs into `~/.coc/skills/` on first
 * startup when they are not already present.
 */
export const DEFAULT_BUNDLED_SKILLS: readonly string[] = [
    'rethink',
    'kb-refresh',
    'fresh-written',
    'terse-replies',
    'delegate',
    'grill-me',
    'cron',
    'canvas',
    'ultra-ralph',
    'classify-diff',
    'dream',
    'trace-callstack',
    'propose-diff',
    'todo',
    'why',
    'what',
    'how',
];

// ── agentProviderRouting.auto custom validation ───────────────────────────────

const VALID_CONCRETE_PROVIDER_VALUES = ['copilot', 'codex', 'claude', 'opencode', 'freehand'] as const;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConcreteProvider(value: unknown): boolean {
    return typeof value === 'string' && (VALID_CONCRETE_PROVIDER_VALUES as readonly string[]).includes(value);
}

function validatePercent(value: unknown, key: string): string | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
        ? undefined
        : `${key} must be an integer between 0 and 100`;
}

function validateAutoProviderRouting(value: unknown): string | undefined {
    if (!isObject(value)) {
        return 'agentProviderRouting.auto must be an object';
    }
    const rules = value.rules;
    if (rules !== undefined) {
        if (!Array.isArray(rules)) {
            return 'agentProviderRouting.auto.rules must be an array';
        }
        for (const [index, rule] of rules.entries()) {
            if (!isObject(rule)) {
                return `agentProviderRouting.auto.rules[${index}] must be an object`;
            }
            if (!isConcreteProvider(rule.provider)) {
                return `agentProviderRouting.auto.rules[${index}].provider must be one of: ${VALID_CONCRETE_PROVIDER_VALUES.join(', ')}`;
            }
            if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
                return `agentProviderRouting.auto.rules[${index}].enabled must be a boolean`;
            }
            if (rule.minimumRemainingPercent !== undefined) {
                const err = validatePercent(rule.minimumRemainingPercent, `agentProviderRouting.auto.rules[${index}].minimumRemainingPercent`);
                if (err) { return err; }
            }
            if (rule.weeklyGuard !== undefined) {
                if (!isObject(rule.weeklyGuard)) {
                    return `agentProviderRouting.auto.rules[${index}].weeklyGuard must be an object`;
                }
                if (rule.weeklyGuard.enabled !== undefined && typeof rule.weeklyGuard.enabled !== 'boolean') {
                    return `agentProviderRouting.auto.rules[${index}].weeklyGuard.enabled must be a boolean`;
                }
                if (rule.weeklyGuard.minimumRemainingPercent !== undefined) {
                    const err = validatePercent(rule.weeklyGuard.minimumRemainingPercent, `agentProviderRouting.auto.rules[${index}].weeklyGuard.minimumRemainingPercent`);
                    if (err) { return err; }
                }
            }
        }
    }
    if (value.fallbackProvider !== undefined && !isConcreteProvider(value.fallbackProvider)) {
        return `agentProviderRouting.auto.fallbackProvider must be one of: ${VALID_CONCRETE_PROVIDER_VALUES.join(', ')}`;
    }
    return undefined;
}

const DEFAULT_AUTO_PROVIDER_ROUTING = {
    rules: [
        { provider: 'claude', enabled: true, minimumRemainingPercent: 33, weeklyGuard: { enabled: true, minimumRemainingPercent: 33 } },
        { provider: 'codex', enabled: true, minimumRemainingPercent: 33, weeklyGuard: { enabled: true, minimumRemainingPercent: 33 } },
        { provider: 'copilot', enabled: true, minimumRemainingPercent: 10, weeklyGuard: { enabled: true, minimumRemainingPercent: 10 } },
    ],
    fallbackProvider: 'copilot',
} as const;

// ── the spec ──────────────────────────────────────────────────────────────────

export const CONFIG_SPEC = {
    /** Default AI model */
    model: setting({
        value: { kind: 'string', nonEmpty: true },
        default: undefined,
        runtime: 'live',
    }),
    /** Default parallelism limit */
    parallel: setting({
        // integer matches the file schema; the admin API previously accepted
        // decimals it could not re-load from disk.
        value: { kind: 'number', integer: true, gt: 0 },
        default: 5,
        runtime: 'live',
    }),
    /** Default output format */
    output: enumOf({
        values: ['table', 'json', 'csv', 'markdown'],
        default: 'table',
        runtime: 'live',
    }),
    /** Auto-approve all AI permission requests */
    approvePermissions: bool({ default: false }),
    /** Path to MCP config file */
    mcpConfig: str({ default: undefined }),
    /** Default timeout in seconds */
    timeout: setting({
        value: { kind: 'number', gt: 0, nullable: true },
        default: undefined,
        runtime: 'live',
    }),
    /** Default AI idle timeout in seconds */
    idleTimeout: setting({
        // Idle (no streaming activity) budget, seconds. Blank means the
        // 1-hour SDK default; there is no "disabled" value.
        value: { kind: 'number', gt: 0, nullable: true },
        default: undefined,
        runtime: 'live',
    }),
    /** Save CLI run results to process store (default: true) */
    persist: bool({ default: true }),
    /** Show report_intent tool calls in conversation views (default: false) */
    showReportIntent: bool({ default: false, runtime: 'live' }),
    /** Show the deprecated Plans (Dep.) / Tasks (Dep.) repo sub-tab (default: false) */
    showPlanDepTab: bool({
        default: false, runtime: 'live', runtimeFlag: 'showPlanDepTab',
        ui: {
            group: 'devTools', order: 70, label: 'Show Plans (Dep.) tab',
            hint: 'Show the deprecated Plans/Tasks sub-tab in the repo view. The tab and its data model are deprecated.',
            testId: 'toggle-show-plan-dep-tab',
        },
    }),
    /** How compact to render tool calls in conversation views: 0=full, 1=compact, 2=minimal, 3=whisper */
    toolCompactness: typed<0 | 1 | 2 | 3>()(setting({
        value: { kind: 'number', integer: true, min: 0, max: 3, message: 'toolCompactness must be 0, 1, 2, or 3' },
        default: 3,
        runtime: 'live',
    })),
    /** Density of task cards in the activity tab: 'compact' (default) or 'dense' (single-line) */
    taskCardDensity: enumOf({
        values: ['compact', 'dense'], message: 'taskCardDensity must be "compact" or "dense"',
        default: 'dense',
        runtime: 'live',
    }),
    /** Absorb single-line messages between same-category tool groups (default: true) */
    groupSingleLineMessages: bool({ default: true, runtime: 'live' }),
    /** Chat settings */
    chat: {
        followUpSuggestions: {
            enabled: bool({ default: true, runtime: 'live' }),
            count: setting({
                value: { kind: 'number', integer: true, min: 1, max: 5 },
                default: 3,
                runtime: 'live',
            }),
        },
        askUser: {
            enabled: bool({ default: true, runtime: 'live' }),
        },
        /** Retry a chat turn that failed on a provider usage limit once the limit resets. */
        usageLimitAutoRetry: bool({
            default: true, runtime: 'live',
            ui: {
                tab: 'chat', group: 'aiModes', order: 47, label: 'Auto-retry after usage limits',
                hint: 'When a chat turn fails because the provider hit its usage limit, retry it on the same provider once the limit resets. Uses Cron & Wakeups.',
                testId: 'toggle-usage-limit-auto-retry',
            },
        }),
        /**
         * Admin-configured global system prompt injected into user-facing agent
         * sessions across all providers. Empty/unset means no global prompt.
         */
        globalSystemPrompt: setting({
            // Global system prompt injected into user-facing agent sessions across
            // all providers. Rendered bespoke on Admin -> System Prompts (no `ui`).
            // Live so edits apply without a server restart; nullable + clearOnEmpty
            // so saving an empty prompt clears the stored value.
            value: { kind: 'string', nullable: true, clearOnEmpty: true },
            default: undefined,
            runtime: 'live',
        }),
    },
    /** Serve command defaults */
    serve: {
        port: num({ integer: true, gt: 0, max: 65535, default: 4000 }),
        host: str({ default: '127.0.0.1' }),
        dataDir: str({ default: '~/.coc' }),
        theme: enumOf({ values: ['auto', 'light', 'dark'], default: 'auto' }),
        /** Custom display name shown in the dashboard title bar (default: shortened os.hostname()) */
        serverName: setting({
            value: { kind: 'string', maxLength: 64, nullable: true, clearOnEmpty: true },
            default: undefined,
            runtime: 'live',
        }),
    },
    /** Queue defaults */
    queue: {
        historyLimit: num({ integer: true, gt: 0, default: undefined, customMerge: true }),
        restartPolicy: enumOf({ values: ['fail', 'requeue', 'requeue-if-retriable'], default: undefined, customMerge: true }),
        restartPickupDelayMs: num({ integer: true, min: 0, default: undefined, customMerge: true }),
        quotaAutoPause: {
            enabled: bool({ default: undefined, customMerge: true }),
            threshold: num({ min: 0, max: 1, default: undefined, customMerge: true }),
            action: enumOf({ values: ['autopilot', 'all'], default: undefined, customMerge: true }),
            respectOverage: bool({ default: undefined, customMerge: true }),
        },
    },
    /** Models whitelist configuration */
    models: {
        enabled: typed<string[]>()(custom({ default: undefined, customMerge: true })),
        /** Per-model reasoning effort overrides (modelId → effort). */
        reasoningEfforts: typed<Record<string, string>>()(custom({ default: undefined, customMerge: true })),
        /** Provider-scoped model settings. */
        providers: typed<Record<string, ProviderModelSettings>>()(custom({ default: undefined, customMerge: true })),
    },
    /** Logging configuration */
    logging: typed<LoggingConfig>()(custom({ default: undefined, customMerge: true })),
    /** Terminal configuration */
    terminal: {
        enabled: bool({
            default: true, runtime: 'restartRequired', runtimeFlag: 'terminalEnabled',
            ui: {
                group: 'devTools', order: 10, label: 'Terminal', badge: 'restart',
                hint: 'Web terminal for shell access to the server machine. Toggling requires a server restart.',
                testId: 'toggle-terminal-enabled',
            },
        }),
    },
    /** My Work configuration */
    myWork: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'myWorkEnabled',
            ui: {
                group: 'dashboard', order: 20, label: 'My Work',
                hint: 'Personal landing page with action items and weekly summaries.',
                testId: 'toggle-mywork-enabled',
            },
        }),
        todayView: bool({
            default: false, runtime: 'live', runtimeFlag: 'myWorkTodayViewEnabled',
            ui: {
                group: 'dashboard', order: 21, label: 'My Work — Today view',
                hint: 'Actionable Today tab in My Work with checkbox toggling and quick-add.',
                testId: 'toggle-mywork-today-view-enabled',
            },
        }),
    },
    /** My Life configuration */
    myLife: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'myLifeEnabled',
            ui: {
                group: 'dashboard', order: 30, label: 'My Life',
                hint: 'Personal page with goals, journal, and life admin.',
                testId: 'toggle-mylife-enabled',
            },
        }),
    },
    /** Workflows configuration */
    workflows: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'workflowsEnabled',
            ui: {
                group: 'devTools', order: 20, label: 'Workflows Tab',
                hint: 'YAML workflow runner tab in repo view.',
                testId: 'toggle-workflows-enabled',
            },
        }),
    },
    /** Pull Requests configuration */
    pullRequests: {
        enabled: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'pullRequestsEnabled',
            ui: {
                group: 'devTools', order: 30, label: 'Pull Requests Tab',
                hint: 'Pull request list tab in repo view.',
                testId: 'toggle-pull-requests-enabled',
            },
        }),
        /** AI-suggested reviews: surfaces a ranked "For You" section in the PR queue. Disabled by default. */
        suggestions: bool({
            default: false, runtime: 'live', runtimeFlag: 'pullRequestsSuggestionsEnabled',
            ui: {
                group: 'devTools', order: 40, label: 'PR Review Suggestions', dependsOn: 'pullRequests.enabled',
                hint: "AI-ranked suggestions for which open PRs to review, based on your review history. Adds a 'For You' filter pill to the PR queue.",
                testId: 'toggle-pull-requests-suggestions-enabled',
            },
        }),
        /** Automatically classify open Team PR diffs. Disabled by default. */
        autoClassifyTeam: bool({
            default: false, runtime: 'live', runtimeFlag: 'pullRequestsAutoClassifyTeamEnabled',
            ui: {
                group: 'devTools', order: 50, label: 'Auto-classify Team PRs', dependsOn: 'pullRequests.enabled',
                hint: 'Automatically queues lightweight diff classification for open Pull Requests tab Team roster PRs.',
                testId: 'toggle-pull-requests-auto-classify-team-enabled',
            },
        }),
    },
    /** Servers configuration (multi-server connection manager). */
    servers: {
        enabled: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'serversEnabled',
            ui: {
                group: 'devTools', order: 60, label: 'Servers',
                hint: 'Multi-server connection manager (devtunnel).',
                testId: 'toggle-servers-enabled',
            },
        }),
    },
    /**
     * Sandboxes: where worktree sets are made, and hosting them for other CoC
     * servers' projects (Admin > Sandboxes).
     */
    sandboxes: {
        /** Folder for sandboxes and their shared clones. Empty = `<dataDir>/sandboxes`. */
        location: setting({
            value: { kind: 'string' }, default: '', runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 10, label: 'Sandbox location',
                hint: 'Folder where sandboxes and Git worktrees are made, with one shared clone per repo URL under its repos folder. Leave empty to use the sandboxes folder in the CoC data directory (~/.coc/sandboxes). Existing sandboxes stay where they were made.',
                control: { type: 'text', placeholder: '~/.coc/sandboxes' }, testId: 'input-sandboxes-location',
            },
        }),
        /** Host repo sandboxes for other CoC servers' projects. Disabled by default. */
        hostEnabled: bool({
            default: false, runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 20, label: 'Host sandboxes for other servers', badge: 'experimental',
                hint: 'Lets other CoC servers that can reach this one run project chats here. For each chat this server clones the repo URLs with its own Git credentials (once per URL) and makes a fresh worktree set on a new branch. Any URL its Git can clone is accepted; local paths and file:// are refused.',
                testId: 'toggle-sandboxes-host-enabled',
            },
        }),
        /** Maximum sandboxes that may exist at once on this server. Default: 10. */
        maxSandboxes: setting({
            value: { kind: 'number', integer: true, min: 1 }, default: 10, runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 30, label: 'Maximum sandboxes', dependsOn: 'sandboxes.hostEnabled',
                hint: 'How many hosted sandboxes may exist at once. New requests are refused until one is discarded.',
                control: { type: 'number', min: 1 }, testId: 'input-sandboxes-max',
            },
        }),
        /** Remove hosted sandboxes idle this many days. 0 = never. Default: 7. */
        idleDays: setting({
            value: { kind: 'number', integer: true, min: 0 }, default: 7, runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 40, label: 'Remove idle sandboxes after (days)', dependsOn: 'sandboxes.hostEnabled',
                hint: 'Hosted sandboxes with no chat activity for this many days are removed. A sandbox with uncommitted changes, or commits that are in no pull request, is kept. 0 keeps them until discarded.',
                control: { type: 'number', min: 0 }, testId: 'input-sandboxes-idle-days',
            },
        }),
        /** Maximum sandboxes per repo URL at once, unless `repoLimits` names that repo. Default: 5. */
        maxPerRepo: setting({
            value: { kind: 'number', integer: true, min: 1 }, default: 5, runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 32, label: 'Maximum sandboxes per repo', dependsOn: 'sandboxes.hostEnabled',
                hint: 'How many hosted sandboxes may use the same repo URL at once. Per-repo limits below override it.',
                control: { type: 'number', min: 1 }, testId: 'input-sandboxes-max-per-repo',
            },
        }),
        /** Per-repo overrides, one `host/owner/repo = N` per line. */
        repoLimits: setting({
            value: { kind: 'string' }, default: '', runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 34, label: 'Per-repo limits', dependsOn: 'sandboxes.hostEnabled',
                hint: 'One repo per line as host/owner/repo = N, for example github.com/acme/monorepo = 2. Lines that do not parse are ignored.',
                control: { type: 'textarea' }, testId: 'textarea-sandboxes-repo-limits',
            },
        }),
        /** Free space (GB) to keep on the sandbox location's disk. 0 = only require the checkout to fit. Default: 5. */
        minFreeGb: setting({
            value: { kind: 'number', min: 0 }, default: 5, runtime: 'live',
            ui: {
                tab: 'sandboxes', group: 'sandboxes', order: 36, label: 'Keep free on disk (GB)', dependsOn: 'sandboxes.hostEnabled',
                hint: 'Before making a sandbox, CoC measures each repo\'s checkout size from Git and checks the free space on the disk that holds the sandbox location. If the checkouts would leave less than this much free, the sandbox is refused with the size it needs, so big repos get fewer sandboxes as the disk fills.',
                control: { type: 'number', min: 0 }, testId: 'input-sandboxes-min-free',
            },
        }),
    },
    /** Language-server process limits. Each live session is a real OS process. */
    languageServers: {
        /** Maximum live language-server processes across all workspaces. Default: 24. */
        maxSessions: setting({
            value: { kind: 'number', integer: true, min: 1 },
            default: 24,
            runtime: 'live',
        }),
        /** Maximum live processes in one workspace. Monorepos may need more than the default 8. */
        maxSessionsPerWorkspace: setting({
            value: { kind: 'number', integer: true, min: 1 },
            default: 8,
            runtime: 'live',
        }),
    },
    /** Ralph mode configuration (autonomous iterative coding loop). Disabled by default. */
    ralph: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'ralphEnabled',
            ui: {
                tab: 'ai', group: 'aiModes', order: 10, label: 'Ralph Mode', badge: 'experimental',
                hint: 'Autonomous iterative coding loop — stateless agents with fresh context per iteration.',
                testId: 'toggle-ralph-enabled',
            },
        }),
        finalCheck: {
            /**
             * Maximum number of automated gap-fix loops to run after the initial
             * implementation loop. Must be a positive integer. Default: 3.
             */
            maxGapFixLoops: setting({
                value: { kind: 'number', integer: true, min: 1 },
                default: 3,
                runtime: 'live',
            }),
        },
    },
    /** Sentinel dispatcher mode in the dashboard picker. Disabled by default. */
    sentinel: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'sentinelEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelMode', order: 32, label: 'Sentinel Mode', badge: 'experimental',
                hint: 'Show the Sentinel dispatcher mode in the dashboard chat picker. Phone threads always use it.',
                testId: 'toggle-sentinel-enabled',
            },
        }),
    },
    /**
     * Dangerous-command guard: screens ask-mode shell commands against a
     * built-in disallow list and asks the user before running a match.
     * Disabled by default.
     */
    dangerousCommandGuard: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'dangerousCommandGuardEnabled',
            ui: {
                tab: 'ai', group: 'aiModes', order: 35, label: 'Dangerous command guard', badge: 'experimental',
                hint: 'In ask mode, screen shell commands against a built-in disallow list (rm -rf /, dd, curl | sh, shutdown) and ask you to approve before they run.',
                testId: 'toggle-dangerous-command-guard-enabled',
            },
        }),
    },
    /** Cron/recurring follow-up subsystem configuration. Disabled by default. */
    cron: {
        enabled: bool({
            default: true, absentFallback: false, runtime: 'restartRequired', runtimeFlag: 'cronEnabled',
            ui: {
                group: 'infrastructure', order: 10, label: 'Cron & Wakeups', badge: 'restart',
                hint: 'Recurring follow-up crons and one-shot scheduleWakeup tool. Toggling requires a server restart to (de)wire infrastructure.',
                testId: 'toggle-cron-enabled',
            },
        }),
    },
    /** Dreams review subsystem configuration. Disabled by default. */
    dreams: {
        // `dreams.enabled` is rendered bespoke in the admin Dreams tab
        // (Knowledge nav group), not on the general Settings → Features grid, so it
        // intentionally omits a `ui` block. Runtime flag + PUT validation are unchanged.
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'dreamsEnabled',
        }),
        /** Default provider for idle-triggered Dream runs. Defaults to the global provider when unset. */
        provider: enumOf({
            values: ['copilot', 'codex', 'claude', 'opencode', 'freehand'], nullable: true, message: 'dreams.provider must be "copilot", "codex", "claude", "opencode", or "freehand"',
            default: undefined,
            runtime: 'live',
        }),
        /** Default model for idle-triggered Dream runs. Defaults to the provider default when unset. */
        model: setting({
            value: { kind: 'string', nullable: true, clearOnEmpty: true },
            default: undefined,
            runtime: 'live',
        }),
        /** Period between automatic idle dream checks. Default: 5 minutes. */
        idleCheckIntervalMs: setting({
            value: { kind: 'number', integer: true, gt: 0, message: 'dreams.idleCheckIntervalMs must be a positive integer number of milliseconds' },
            default: 5 * 60 * 1000,
            runtime: 'restartRequired',
        }),
        /** Minimum quiet-window duration before automatic dream analysis may run. Default: 15 minutes. */
        minIdleMs: num({ integer: true, min: 0, default: 15 * 60 * 1000 }),
        /** Minimum confidence for candidates to become reviewable. Default: 0.85. */
        confidenceThreshold: num({ min: 0, max: 1, default: 0.85 }),
        /** Maximum visible candidates accepted from one dream pass. Default: 8. */
        maxCandidates: num({ integer: true, gt: 0, default: 8 }),
        /** Maximum recently completed conversations considered per dream pass. Default: 20. */
        conversationLimit: num({ integer: true, gt: 0, default: 20 }),
        /** Timeout for each read-only analyzer/critic AI request. Default: 60 minutes. */
        timeoutMs: setting({
            value: { kind: 'number', integer: true, gt: 0, message: 'dreams.timeoutMs must be a positive integer number of milliseconds' },
            default: 3_600_000,
            runtime: 'live',
        }),
    },
    /** MCP OAuth support (auto-detect mcp.oauth_required events). Disabled by default. */
    mcpOauth: {
        enabled: bool({
            default: false, runtime: 'restartRequired', runtimeFlag: 'mcpOauthEnabled',
            ui: {
                tab: 'integrations', group: 'infrastructure', order: 20, label: 'MCP OAuth', badge: 'restart',
                hint: 'Handle OAuth flows for MCP servers that require authentication. Toggling requires a server restart.',
                testId: 'toggle-mcp-oauth-enabled',
            },
        }),
        /**
         * Periodically dedup `~/.copilot/mcp-oauth-config/` and proactively
         * refresh AAD-backed tokens before they expire. Disabled by default.
         */
        autoRefresh: {
            enabled: bool({
                default: false, runtime: 'restartRequired',
                ui: {
                    tab: 'integrations', group: 'infrastructure', order: 30, label: 'MCP OAuth auto-refresh', badge: 'restart', dependsOn: 'mcpOauth.enabled',
                    hint: "Periodically dedup ~/.copilot/mcp-oauth-config/ and refresh AAD-backed tokens before they expire so HTTP MCP servers don't re-prompt for auth. Toggling requires a server restart.",
                    testId: 'toggle-mcp-oauth-auto-refresh-enabled',
                },
            }),
        },
    },
    /** Vim-style navigation configuration (hjkl pane focus, j/k message stepping). Disabled by default. */
    vimNavigation: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'vimNavigationEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 40, label: 'Vim-style navigation',
                hint: 'Enable hjkl pane navigation, j/k to step through chats and messages, gg/G to jump, i to focus the input, Esc to blur.',
                testId: 'toggle-vim-navigation-enabled',
            },
        }),
    },
    /** Voice dictation in the chat composer, transcribed on this machine. Disabled by default. */
    voice: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'voiceDictationEnabled',
            ui: {
                tab: 'voice', group: 'voice', order: 10, label: 'Voice dictation', badge: 'experimental',
                hint: 'Mic button in the chat composer. Audio is transcribed locally by whisper.cpp (or a running Foundry Local) and never leaves this machine.',
                testId: 'toggle-voice-dictation-enabled',
            },
        }),
        engine: enumOf({
            values: ['whisper-cpp', 'foundry-local'] as const, default: 'whisper-cpp', runtime: 'live',
            ui: {
                tab: 'voice', group: 'voice', order: 20, label: 'Transcription engine',
                hint: 'whisper.cpp runs the whisper-cli binary with a model downloaded below. Foundry Local uses its local service on localhost.',
                dependsOn: 'voice.enabled', testId: 'select-voice-engine',
                control: { type: 'select', options: [{ value: 'whisper-cpp', label: 'whisper.cpp' }, { value: 'foundry-local', label: 'Foundry Local' }] },
            },
        }),
        /** whisper.cpp model, picked and downloaded on Admin > Voice. */
        model: enumOf({
            values: [
                'tiny.en', 'base.en', 'small.en', 'medium.en',
                'tiny', 'base', 'small', 'medium',
                'large-v3-turbo-q5_0', 'large-v3-turbo', 'large-v3',
            ] as const,
            default: 'base.en', runtime: 'live',
        }),
        /** Path to whisper-cli when it is not on PATH or in /opt/homebrew/bin, /usr/local/bin. */
        whisperPath: str({ default: undefined }),
        /** Spoken language for multilingual models ('auto' detects). */
        language: str({ default: 'auto' }),
        /** Foundry Local model id or alias to transcribe with. */
        foundryModel: str({ default: 'whisper-tiny' }),
    },
    /** Excalidraw diagram support. Disabled by default. */
    excalidraw: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'excalidrawEnabled',
            ui: {
                group: 'review', order: 60, label: 'Excalidraw diagrams',
                hint: 'AI can generate and read Excalidraw diagrams during conversations.',
                testId: 'toggle-excalidraw-enabled',
            },
        }),
    },
    /**
     * Artifacts: AI-written documents, code, diagrams, HTML pages and images in the
     * right panel (the artifact tools, /artifact and /canvas). Enabled by default.
     * The key keeps its historical `canvas` name so existing configs keep working.
     */
    canvas: {
        enabled: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'canvasEnabled',
            ui: {
                group: 'review', order: 61, label: 'Artifacts', badge: 'experimental',
                hint: 'AI can write documents, code, diagrams, HTML pages and images that open beside the chat for you to review and edit.',
                testId: 'toggle-canvas-enabled',
            },
        }),
    },
    /** Run discovered Copilot canvas extensions. Disabled by default. */
    canvasExtensions: {
        enabled: bool({
            default: false, runtime: 'live',
            ui: {
                group: 'review', order: 61.5, label: 'Copilot canvas extensions', badge: 'experimental',
                hint: 'Allows Node code from opened repos, ~/.copilot/extensions and conversation-generated packages. This grants filesystem and network access; a guest view is not a Node sandbox.',
                testId: 'toggle-canvas-extensions-enabled',
            },
        }),
        /** Reuse one saved instance per extension canvas per conversation. Enabled by default. */
        singletonPerSession: bool({
            default: true, runtime: 'live',
            ui: {
                group: 'review', order: 61.6, label: 'One canvas extension instance per chat',
                hint: 'Opening an extension canvas reuses its saved instance in the same chat instead of creating another. Existing extra instances are kept.',
                dependsOn: 'canvasExtensions.enabled', badge: 'experimental', testId: 'toggle-canvas-extensions-singleton',
            },
        }),
    },
    /** Desktop browser control. Disabled by default. */
    browserControl: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'browserControlEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 10, label: 'Browser control',
                hint: 'Allow AI tools to control the desktop browser. Use /browser to activate browser guidance.',
                badge: 'experimental', testId: 'toggle-browser-control-enabled',
            },
        }),
        framesEnabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserFrameControlEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 11, label: 'Browser frame control',
                hint: 'Include and target nested browser frames when browser control is enabled.',
                dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-frame-control-enabled',
            },
        }),
        richPasteEnabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserRichPasteEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 12, label: 'Browser rich paste',
                hint: 'Allow bounded HTML and plain-text clipboard paste into an already focused editable selection. Requires frame control. Clipboard contents are not restored.',
                dependsOn: 'browserControl.framesEnabled', badge: 'experimental', testId: 'toggle-browser-rich-paste-enabled',
            },
        }),
        backgroundEnabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserBackgroundControlEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 13, label: 'Background browser control',
                hint: 'Keep browser control working for a workspace while the desktop window shows another workspace. Actions run on the hidden tab without switching or taking focus.',
                dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-background-control-enabled',
            },
        }),
        navigationApprovalEnabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserNavigationApprovalEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 14, label: 'Ask before new sites',
                hint: 'Ask before AI browser control loads a page from a new root domain (for example google.com). Turn off to allow every site.',
                dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-navigation-approval-enabled',
            },
        }),
        humanTakeoverEnabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'browserHumanTakeoverEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 15, label: 'Browser human takeover',
                hint: 'Pause browser input and observation privately until you explicitly return control. Pending actions require page validation.',
                dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-human-takeover-enabled',
            },
        }),
        cursorOverlayEnabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserCursorOverlayEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 16, label: 'Show AI cursor',
                hint: 'Draw a cursor and short click, typing, key and scroll effects inside the page while AI controls a browser tab. Hidden from AI screenshots and snapshots.',
                dependsOn: 'browserControl.enabled', badge: 'experimental', testId: 'toggle-browser-cursor-overlay-enabled',
            },
        }),
        demoRecordingEnabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'browserDemoRecordingEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 17, label: 'Record browser demos',
                hint: 'Show Record in desktop browser tabs to capture a reviewed, action-only demo for the current chat. Typed values, screenshots and video are never captured; nothing is sent until you choose Send.',
                badge: 'experimental', testId: 'toggle-browser-demo-recording-enabled',
            },
        }),
        annotationEnabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserAnnotationEnabled',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 18, label: 'Browser annotations',
                hint: 'Select page elements or areas and attach screenshot comments to chat messages in desktop browser tabs.',
                testId: 'toggle-browser-annotation-enabled',
            },
        }),
    },
    /** Target for native Azure CLI IC3 own-user Ask commands. */
    teamsIc3OwnCommands: {
        workspaceId: typed<string>()(setting({
            value: {
                kind: 'custom',
                validate: value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
                    ? undefined : 'Select a local workspace ID registered on this server.',
            },
            default: '', runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsOwnCommands', order: 20, label: 'Command workspace', dependsOn: 'features.teamsIc3OwnCommands',
                hint: 'Required. Teams commands run in this registered local workspace or project on the configured machine, not the dashboard selection.',
                control: { type: 'workspace', includeRepoGroups: true }, testId: 'select-teams-ic3-command-workspace',
            },
        })),
    },
    teamsRouting: {
        workspaceId: typed<string>()(setting({
            value: {
                kind: 'custom',
                validate: value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
                    ? undefined : 'Select a local workspace ID registered on this server.',
            },
            default: '', runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsBridge', order: 2, label: 'Mention and reaction workspace',
                hint: 'Teams mentions and reactions use this workspace on the configured server.',
                control: { type: 'workspace', includeRepoGroups: true }, testId: 'select-teams-routing-workspace',
            },
        })),
    },
    /** Execution target and dispatcher for own-user Teams Robot reactions. */
    teamsReactionDelegation: {
        workspaceId: typed<string>()(setting({
            value: {
                kind: 'custom',
                validate: value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
                    ? undefined : 'Select a local workspace ID registered on this server.',
            },
            default: '', runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsReactionDelegation', order: 20, label: 'Execution workspace', dependsOn: 'features.teamsReactionDelegation',
                hint: 'Required when enabled. Teams reaction jobs run in this registered local workspace or project on the configured machine, with its normal provider and model defaults.',
                control: { type: 'workspace', includeRepoGroups: true }, testId: 'select-teams-reaction-workspace',
            },
        })),
        dispatcherSkill: typed<string>()(setting({
            value: {
                kind: 'custom',
                validate: value => typeof value === 'string' && value.length <= 256
                    && (value === '' || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value))
                    ? undefined : 'Select one dispatcher skill by name, not a file path.',
            },
            default: '', runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsReactionDelegation', order: 30, label: 'Dispatcher skill', dependsOn: 'features.teamsReactionDelegation',
                hint: 'Select one enabled skill from the execution workspace to handle Teams reactions. Its instructions define task interpretation, specialists, permissions and procedure. This is prompt policy, not an authorization boundary.',
                control: { type: 'skill', workspaceKey: 'teamsRouting.workspaceId' },
                testId: 'select-teams-reaction-dispatcher-skill',
            },
        })),
    },
    teamsOutboundCompliance: {
        prompt: setting({
            value: { kind: 'string' }, default: '', runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsOutboundCompliance', order: 20, label: 'Compliance decision prompt', dependsOn: 'features.teamsOutboundCompliance',
                hint: 'Describe when outbound text is allowed or blocked (required while the check is on). The check sees the full outgoing message and what triggered it, not other chat history. If the policy rejects it or the check fails, nothing is sent to Teams and the Teams status card shows why.',
                control: { type: 'textarea' }, testId: 'textarea-teams-outbound-compliance-prompt',
            },
        }),
    },
    /** Kusto query canvas (interactive KQL query + charts). Disabled by default. */
    kusto: {
        enabled: bool({
            default: false, runtime: 'live', runtimeFlag: 'kustoEnabled',
            ui: {
                tab: 'integrations', group: 'review', order: 62, label: 'Kusto query canvas', badge: 'experimental',
                hint: 'AI and users can run Kusto (KQL) queries against Azure Data Explorer in an interactive canvas with tables and charts.',
                testId: 'toggle-kusto-enabled',
            },
        }),
        azureCli: {
            account: typed<string>()(custom({ default: '' })),
            tenant: typed<string>()(custom({ default: '' })),
            subscription: typed<string>()(custom({ default: '' })),
        },
    },
    /** `system_one` LLM tool (quick Copilot-backed decisions over chat context). Enabled by default. */
    LLMToolSystemOne: {
        enabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'llmToolSystemOneEnabled',
            ui: {
                group: 'review', order: 64, label: 'System One tool', badge: 'experimental',
                hint: 'Chat AI can call `system_one` for fast yes/no, choice, or score judgments over earlier tool output, files, or short text. Always runs on Copilot (gpt-6-luna), so in Claude, Codex, or OpenCode chats the referenced content is also sent to Copilot.',
                testId: 'toggle-llm-tool-system-one-enabled',
            },
        }),
    },
    /** Container default agent — smart routing session. Disabled by default. */
    containerDefaultAgent: {
        enabled: bool({ default: false, runtime: 'live', runtimeFlag: 'containerDefaultAgentEnabled' }),
    },
    /** Auto agent provider routing configuration. */
    agentProviderRouting: {
        auto: typed<AutoProviderRoutingConfig, ResolvedAutoProviderRoutingConfig>()(setting({
            value: { kind: 'custom', validate: validateAutoProviderRouting },
            default: DEFAULT_AUTO_PROVIDER_ROUTING,
            runtime: 'restartRequired',
            customMerge: true,
        })),
    },
    /** Codex SDK provider support. Disabled by default. */
    codex: {
        enabled: bool({ default: false, runtime: 'live', runtimeFlag: 'codexEnabled' }),
    },
    /** Claude Code SDK provider support. Disabled by default. */
    claude: {
        enabled: bool({ default: false, runtime: 'live', runtimeFlag: 'claudeEnabled' }),
    },
    /** OpenCode SDK provider support. Disabled by default. */
    opencode: {
        enabled: bool({ default: false, runtime: 'live', runtimeFlag: 'opencodeEnabled' }),
    },
    /** Freehand ACP agent support (`freehand acp`). Disabled by default. */
    freehand: {
        enabled: bool({ default: false, runtime: 'live', runtimeFlag: 'freehandEnabled' }),
    },
    /**
     * Concrete default AI provider when Auto routing is disabled.
     * Per-chat provider selection overrides this value.
     */
    defaultProvider: enumOf({
        values: ['copilot', 'codex', 'claude', 'opencode', 'freehand'], message: 'defaultProvider must be "copilot", "codex", "claude", "opencode", or "freehand"',
        default: 'copilot',
        runtime: 'restartRequired',
        runtimeFlag: 'defaultProvider',
    }),
    /** One-shot Copilot transport; credentials follow the Copilot CLI. */
    copilot: {
        transformTransport: enumOf({
            values: ['sdk', 'direct'],
            default: 'direct',
            runtime: 'restartRequired',
            ui: { tab: 'ai', group: 'aiModes', order: 42, label: 'Copilot one-shot transport',
                hint: 'Used by System One, titles, and other one-shot requests. Direct HTTP uses the Copilot CLI login. Restart the server to apply.',
                badge: 'restart', control: { type: 'select', options: [{ value: 'sdk', label: 'SDK' }, { value: 'direct', label: 'Direct HTTP' }] },
                testId: 'select-copilot-transform-transport' },
        }),
    },
    /** Development feature flags. */
    features: {
        autoMemoryPromotion: bool({ default: false }),
        focusedDiff: bool({
            default: false, runtime: 'live', runtimeFlag: 'focusedDiffEnabled',
            ui: {
                group: 'review', order: 10, label: 'Focused Diff',
                hint: 'AI-powered hunk classification for PR diffs. Highlights logic changes and dims mechanical edits.',
                testId: 'toggle-focused-diff-enabled',
            },
        }),
        /** Direct commit SHA lookup in the Git tab. Disabled by default. */
        gitCommitLookup: bool({ default: false, sourceTracked: false }),
        /** Searchable changed-file navigation from diff headers. Enabled by default. */
        diffFilePicker: bool({
            default: true, runtime: 'live', runtimeFlag: 'diffFilePickerEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 50, label: 'Diff header file picker',
                hint: 'Click the file path in a multi-file diff header to search and jump to another changed file.',
                testId: 'toggle-diff-file-picker-enabled',
            },
        }),
        /** Full-content search across changed files in multi-file reviews. Disabled by default. */
        diffContentSearch: bool({
            default: false, runtime: 'live', runtimeFlag: 'diffContentSearchEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 55, label: 'Diff content search',
                hint: 'Search the old and new contents of changed files in commit, branch, pull request and working changes reviews.',
                testId: 'toggle-diff-content-search-enabled',
            },
        }),
        /** Classic/Editor engine switch in file diff toolbars. Disabled by default; off means the Editor engine. */
        diffEngineToggle: bool({
            default: false, runtime: 'live', runtimeFlag: 'diffEngineToggleEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 57, label: 'Diff engine toggle',
                hint: 'Show the Classic/Editor switch in file diff toolbars. When off, diffs use the Editor and switch to Classic only for content the Editor cannot show.',
                testId: 'toggle-diff-engine-toggle-enabled',
            },
        }),
        /** Chat Pad sticky note and the `pad_set` LLM tool. Disabled by default. */
        chatPad: bool({
            default: false, runtime: 'live', runtimeFlag: 'chatPadEnabled',
            ui: {
                tab: 'chat', group: 'review', order: 35, label: 'Chat Pad', badge: 'experimental',
                hint: 'A sticky note at the top-right of each chat where the AI saves key facts (IDs, accounts, times) with the pad_set tool. You can copy, edit, add and delete rows.',
                testId: 'toggle-chat-pad-enabled',
            },
        }),
        /** Commit chat bottom-right lens placement on desktop commit-review surfaces. Disabled by default. */
        commitChatLens: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'commitChatLensEnabled',
            ui: {
                tab: 'appearance', group: 'uiChat', order: 50, label: 'Review chat lens', badge: 'experimental',
                hint: 'Open unpinned commit and pull-request review chat as a desktop bottom-right lens instead of the side panel or drawer.',
                testId: 'toggle-commit-chat-lens-enabled',
            },
        }),
        /** Dormant mode for the lens when the cursor leaves: 'ghost' fades to near-transparent, 'pill' collapses to a compact pill, 'ghost-then-pill' fades then auto-collapses to the pill after 15s. Defaults to 'ghost'. */
        commitChatLensDormantMode: enumOf({
            values: ['ghost', 'pill', 'ghost-then-pill'], message: "features.commitChatLensDormantMode must be 'ghost', 'pill', or 'ghost-then-pill'",
            default: 'ghost',
            runtime: 'live',
            runtimeFlag: 'commitChatLensDormantMode',
            ui: {
                tab: 'appearance', group: 'uiChat', order: 51, label: 'Lens dormant mode', dependsOn: 'features.commitChatLens',
                hint: 'How the lens recedes when your cursor leaves it. Ghost fades to near-transparent; Pill collapses to a compact status pill; Ghost fade, then pill fades first and auto-collapses to the pill after 15s of inactivity.',
                control: {
                    type: 'select',
                    options: [
                        { value: 'ghost', label: 'Ghost fade' },
                        { value: 'pill', label: 'Collapse to pill' },
                        { value: 'ghost-then-pill', label: 'Ghost fade, then pill' },
                    ],
                },
                testId: 'select-commit-chat-lens-dormant-mode',
            },
        }),
        /** Auto agent provider routing in Admin -> AI Provider. Disabled by default. */
        autoAgentProviderRouting: bool({ default: false, runtime: 'restartRequired', runtimeFlag: 'autoAgentProviderRoutingEnabled' }),
        /** Read-only native Copilot/Codex/Claude CLI sessions tab. Disabled by default. */
        nativeCliSessions: bool({
            default: false, runtime: 'live', runtimeFlag: 'nativeCliSessionsEnabled',
            ui: {
                group: 'dashboard', order: 60, label: 'Native CLI sessions', badge: 'experimental',
                hint: 'Read-only CLI Sessions tab that lists native Copilot, Codex, and Claude Code sessions for the active workspace.',
                testId: 'toggle-native-cli-sessions-enabled',
            },
        }),
        teamsBridgeObservability: bool({
            default: false, runtime: 'live', runtimeFlag: 'teamsBridgeObservabilityEnabled',
            ui: {
                tab: 'teams', group: 'teamsBridge', order: 61, label: 'Teams bridge observability', badge: 'experimental',
                hint: 'Collect safe, bounded history for normal CoC Teams channel connections.',
                testId: 'toggle-teams-bridge-observability-enabled',
            },
        }),
        teamsAiAnswerRelay: bool({
            default: true, runtime: 'live', runtimeFlag: 'teamsAiAnswerRelayEnabled',
            ui: {
                tab: 'teams', group: 'teamsBridge', order: 61.5, label: 'Teams AI answer relay', badge: 'experimental',
                hint: 'Reply with completed Ask answers or safe terminal notices in their originating Teams threads for new requests. Turn off to stop answer relay and thread reply polling immediately; no restart or reconnect required.',
                testId: 'toggle-teams-ai-answer-relay-enabled',
            },
        }),
        teamsMessageReaction: bool({
            default: false, runtime: 'live', runtimeFlag: 'teamsMessageReactionEnabled',
            ui: {
                tab: 'teams', group: 'teamsBridge', order: 61.75, label: 'Teams message reaction', badge: 'experimental',
                hint: 'Attempt a Like reaction on new channel messages before processing; ordinary replies remain unchanged.',
                testId: 'toggle-teams-message-reaction-enabled',
            },
        }),
        /** Own-user @coc prompts start Ask chats. Disabled by default. */
        teamsIc3OwnCommands: bool({
            default: false, runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsOwnCommands', order: 10, label: 'Enable IC3 @coc own commands', badge: 'experimental',
                hint: 'Answer Teams messages of the form @coc <prompt>. Each Teams chat gets one Ask conversation in the shared mention and reaction workspace, and answers go back through IC3. Needs the IC3 region saved in the Teams connection card. Interactive questions stay in the dashboard.',
                testId: 'toggle-teams-ic3-own-commands-enabled',
            },
        }),
        /** Own-user Robot reactions delegate separate Ask jobs. Disabled by default. */
        teamsReactionDelegation: bool({
            default: false, runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsReactionDelegation', order: 10, label: 'Enable Robot reaction delegation', badge: 'experimental',
                hint: 'When you react with the Robot emoji in your own, direct or group Teams chats, start a separate Ask job in the shared mention and reaction workspace. The dispatcher skill decides what is allowed and checked; done adds Checkmark, rejected adds Crossmark. Existing approval for the current revision counts as done; missing evidence is rejected. Questions stay in the dashboard.',
                testId: 'toggle-teams-reaction-delegation-enabled',
            },
        }),
        teamsOutboundCompliance: bool({
            default: false, runtime: 'live',
            ui: {
                tab: 'teams', group: 'teamsOutboundCompliance', order: 10, label: 'Outbound compliance check',
                hint: 'Require one Copilot compliance decision before each outbound text message from native @coc mentions and Robot reactions. Applies live to all workspaces on this server.',
                testId: 'toggle-teams-outbound-compliance-enabled',
            },
        }),
        /** Native prerequisite authoring and admission. Enabled by default. */
        sentinelTodoDependencies: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelTodoDependenciesEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.55, label: 'Sentinel To-do dependencies', badge: 'experimental',
                hint: 'Author explicit prerequisites in one Sentinel ledger. Readiness never grants execution authority.',
                testId: 'toggle-sentinel-todo-dependencies-enabled',
            },
        }),
        sentinelTodoCategories: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelTodoCategoriesEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.565, label: 'Sentinel To-do categories', badge: 'experimental',
                hint: 'Workspace categories shared by every Sentinel chat.',
                testId: 'toggle-sentinel-todo-categories-enabled',
            },
        }),
        /** Typed display-only external references on Sentinel items. Enabled by default. */
        sentinelTodoExternalReferences: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelTodoExternalReferencesEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.59, label: 'Sentinel To-do external references', badge: 'experimental',
                hint: 'Display and edit PR, email and web links as references only. References never bind PR outputs or authorize work.',
                testId: 'toggle-sentinel-todo-external-references-enabled',
            },
        }),
        /** Sentinel Coda, the built-in to-do review (visible evidence checks, cron). Enabled by default. */
        sentinelTodoScrubber: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelTodoScrubberEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.6, label: 'Sentinel Coda', badge: 'experimental',
                hint: 'Add the built-in Coda review to the Sentinel To-do tab that checks open items against linked jobs, PRs and commits in a separate read-only chat, on demand or on a schedule. Only evidence-backed Done is applied automatically; other changes are proposals.',
                testId: 'toggle-sentinel-todo-scrubber-enabled',
            },
        }),
        /** Sentinel Refrains: scheduled and on-demand prompts. Enabled by default. */
        sentinelTodoJobs: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelTodoJobsEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.61, label: 'Sentinel Refrains', badge: 'experimental',
                dependsOn: 'sentinel.enabled',
                hint: 'Manage refrains (scheduled and on-demand prompts) from each Sentinel chat\'s To-do tab. Requires Sentinel Mode.',
                testId: 'toggle-sentinel-todo-jobs-enabled',
            },
        }),
        /** `run_tool_script` LLM tool: model-written scripts that call CoC tools. Enabled by default. */
        toolScripting: bool({
            default: true, runtime: 'live', runtimeFlag: 'toolScriptingEnabled',
            ui: {
                group: 'review', order: 64.5, label: 'Tool scripting', badge: 'experimental',
                hint: 'Chat AI can call `run_tool_script` to run a short JavaScript script that calls other enabled CoC tools in loops or in parallel, returning only the script result. Approval-gated tools still ask.',
                testId: 'toggle-tool-scripting-enabled',
            },
        }),
        /** Allow scripts to call workspace MCP servers. Requires toolScripting; default on. */
        toolScriptingMcp: bool({
            default: true, runtime: 'live',
            ui: {
                group: 'review', order: 64.55, label: 'MCP in tool scripts', badge: 'experimental',
                dependsOn: 'features.toolScripting',
                hint: 'Allow chat and owner-bound tool scripts to list and call the workspace’s MCP tools, subject to server/tool allowlists and existing approval policy. Requires tool scripting.',
                testId: 'toggle-tool-scripting-mcp-enabled',
            },
        }),
        /** Read-only `query_pull_request` LLM tool (GitHub / Azure DevOps PRs). Disabled by default. */
        queryPullRequestTool: bool({
            default: true, runtime: 'live', runtimeFlag: 'queryPullRequestToolEnabled',
            ui: {
                group: 'review', order: 64.6, label: 'Query pull request tool', badge: 'experimental',
                hint: 'Chat AI can call `query_pull_request` to read GitHub or Azure DevOps pull requests (list with filters, or get by ID) for a repository it names, using this server\'s credentials. Read-only.',
                testId: 'toggle-query-pull-request-tool-enabled',
            },
        }),
        sentinelPrOutcomeWake: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelPrOutcomeWakeEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.58, label: 'Sentinel PR outcome wake', badge: 'experimental',
                hint: 'Review exact tracked delegated PR outcomes without granting repair or delegation authority.',
                testId: 'toggle-sentinel-pr-outcome-wake-enabled',
            },
        }),
        /** Return each tracked Sentinel post-mode turn result to the Sentinel. Enabled by default. */
        sentinelFollowUpResults: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelFollowUpResultsEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.585, label: 'Sentinel follow-up results', badge: 'experimental',
                hint: 'Return the result of each message a Sentinel posts into an existing local chat as a review.',
                testId: 'toggle-sentinel-follow-up-results-enabled',
            },
        }),
        /** Return new remote Sentinel requests by polling durable destination receipts. Default on. */
        sentinelRemoteResults: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelRemoteResultsEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.587, label: 'Sentinel remote results', badge: 'experimental',
                hint: 'Track new remote launches and follow-ups and queue their results in the originating Sentinel. This server polls the destination for receipts; the destination needs no connection back. Requires an up-to-date destination. Recovery continues when disabled.',
                testId: 'toggle-sentinel-remote-results-enabled',
            },
        }),
        sentinelTodoDateTimeTriggers: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelTodoDateTimeTriggersEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelTodos', order: 32.57, label: 'Date/time overtures', badge: 'experimental',
                hint: 'Allow one-time dated overtures to wake their owning Sentinel. Does not authorize work.',
                testId: 'toggle-sentinel-todo-date-time-triggers',
            },
        }),
        sentinelDesktopMirror: bool({
            default: false, runtime: 'live', runtimeFlag: 'sentinelDesktopMirrorEnabled',
            ui: {
                tab: 'sentinel', group: 'sentinelMessaging', order: 61.8, label: 'Sentinel desktop messaging mirror', badge: 'experimental',
                hint: "Copy new dashboard messages and final answers to the Sentinel's active messaging binding (for example WhatsApp). Past history is not replayed. WhatsApp uploads are limited to 10 files and 10 MiB in total; delivery failures show in the chat.",
                testId: 'toggle-sentinel-desktop-mirror-enabled',
            },
        }),
        botManagedConversations: bool({
            default: false, runtime: 'live', runtimeFlag: 'botManagedConversationsEnabled',
            ui: {
                tab: 'integrations', group: 'dashboard', order: 61.9, label: 'Bot-managed conversations', badge: 'experimental',
                hint: 'Identify conversations controlled by the Teams or WhatsApp bridge, independently of their AI provider.',
                testId: 'toggle-bot-managed-conversations-enabled',
            },
        }),
        /** Quick Ask side-notes on assistant chat turns (select → ✨ Ask AI → 💡 bubble). Disabled by default. */
        quickAskSidenotes: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'quickAskSidenotesEnabled',
            ui: {
                tab: 'chat', group: 'dashboard', order: 62, label: 'Quick Ask side-notes', badge: 'experimental',
                hint: 'Select text in an assistant chat message to run a cheap one-shot AI lookup, attached as a clickable side-note bubble (never posted into the main thread).',
                testId: 'toggle-quick-ask-sidenotes-enabled',
            },
        }),
        /** Ingest and embed a local PDF when a lone arXiv link is pasted into Notes. Disabled by default. */
        arxivPaperIngest: bool({
            default: false, runtime: 'live', runtimeFlag: 'arxivPaperIngestEnabled',
            ui: {
                tab: 'editors', group: 'editorNotes', order: 10, label: 'Automatic arXiv PDF ingest', badge: 'experimental',
                hint: 'Pasting a lone arXiv link in the Notes editor downloads a local PDF copy and embeds it in the note.',
                testId: 'toggle-arxiv-paper-ingest-enabled',
            },
        }),
        /** Sliding scope switcher (My Work · My Life · active workspace) in the remote-first header. Disabled by default. */
        scopeSwitcher: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'scopeSwitcherEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 66, label: 'Scope slide switcher', badge: 'experimental',
                hint: 'Replace the My Work / My Life toggles and the workspace identity chip with one sliding segmented switcher in the remote-first desktop header.',
                testId: 'toggle-scope-switcher-enabled',
            },
        }),
        /** Pinned repos / repo groups as their own segments inside the scope slide switcher. Disabled by default. */
        pinnedScopes: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'pinnedScopesEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 66.5, label: 'Pinned scope segments', badge: 'experimental',
                hint: 'Pin repos and projects from the workspace picker so they get their own persistent segments in the scope slide switcher, between My Work / My Life and the workspace chip. Requires the scope slide switcher.',
                testId: 'toggle-pinned-scopes-enabled',
            },
        }),
        /** Only one repo group may grant writable membership to a shared root. Disabled by default. */
        repoGroupExclusiveWriter: bool({
            default: false, runtime: 'live', runtimeFlag: 'repoGroupExclusiveWriterEnabled',
            ui: {
                group: 'dashboard', order: 67, label: 'Exclusive project writer', badge: 'experimental',
                hint: 'Shared repos default to read-only in additional projects. Revoke the existing project writer before granting another. Existing conflicts remain unchanged.',
                testId: 'toggle-repo-group-exclusive-writer-enabled',
            },
        }),
        /** Repo-group Workspace chat list aggregates group-owned and member chats. Disabled by default. */
        repoGroupAggregatedChats: bool({
            default: false, runtime: 'live', runtimeFlag: 'repoGroupAggregatedChatsEnabled',
            ui: {
                tab: 'appearance', group: 'uiChat', order: 30, label: 'Aggregated project chats', badge: 'experimental',
                hint: "A project's Workspace chat list also shows every chat in its member repos, with a muted repo prefix. Chats keep their own repo, queue and server; nothing is moved.",
                testId: 'toggle-repo-group-aggregated-chats-enabled',
            },
        }),
        /** Schedule management inside the chat-list "Scheduled" slide (definitions list + right-pane create/edit), retiring the Schedules tab. Enabled by default. */
        schedulesInScheduledSlide: bool({
            default: true, runtime: 'live', runtimeFlag: 'schedulesInScheduledSlideEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 68, label: 'Schedules in Scheduled slide', badge: 'experimental',
                hint: 'Moves schedule management (create/edit/run/pause/delete + run history) into the chat-list "Scheduled" slide, opening create and detail in the main pane and hiding the old Schedules tab.',
                testId: 'toggle-schedules-in-scheduled-slide-enabled',
            },
        }),
        /** User-created chat folders in the chat list (manual organizing layer over chat/task rows). Disabled by default. */
        chatFolders: bool({
            default: false, runtime: 'live', runtimeFlag: 'chatFoldersEnabled',
            ui: {
                tab: 'appearance', group: 'uiChat', order: 20, label: 'Chat folders', badge: 'experimental',
                hint: 'Adds user-created folders to the chat list: name and color a folder, file chats and task rows into it by drag or context menu, and collapse it away. Filing is manual and reversible; nothing is auto-filed.',
                testId: 'toggle-chat-folders-enabled',
            },
        }),
        /** Manual sidebar data refresh on the collapsed workspace rail. Enabled by default. */
        railManualRefresh: bool({
            default: true, runtime: 'live', runtimeFlag: 'railManualRefreshEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 76, label: 'Refresh on collapsed sidebar', badge: 'experimental',
                hint: 'Adds a manual refresh button for sidebar chats and running, queued and pinned jobs.',
                testId: 'toggle-rail-manual-refresh-enabled',
            },
        }),
        /** Desktop Admin selector for configuring a registered remote CoC server. Enabled by default. */
        adminMachineSwitch: bool({
            default: true, runtime: 'live', runtimeFlag: 'adminMachineSwitchEnabled',
            ui: {
                group: 'dashboard', order: 68, label: 'Configure another machine from Admin', badge: 'experimental',
                hint: 'Adds a "Configure machine" selector to the CoC Desktop Admin dialog, so server-owned Admin pages can target a registered remote server. Workspaces, chats and the desktop connection are unchanged.',
                testId: 'toggle-admin-machine-switch-enabled',
            },
        }),
        /** Admin and provider-quota shortcuts on the collapsed workspace rail. Enabled by default. */
        railStatusActions: bool({
            default: true, runtime: 'live', runtimeFlag: 'railStatusActionsEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 74, label: 'Admin and quota on collapsed sidebar', badge: 'experimental',
                hint: 'Also shows the Admin gear and the provider quota ring at the bottom of the collapsed workspace sidebar, reusing the status bar\'s actions and quota data.',
                testId: 'toggle-rail-status-actions-enabled',
            },
        }),
        schedulerDelayHint: bool({
            default: true, runtime: 'live', runtimeFlag: 'schedulerDelayHintEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 75, label: 'Scheduler delay hint', badge: 'experimental',
                hint: 'Shows the configured delay between tasks on the ALL and AP scheduler buttons for each scope.',
                testId: 'toggle-scheduler-delay-hint-enabled',
            },
        }),
        /** Ctrl/Cmd+K quick switcher over workspaces, recent chats and dashboard pages. On by default. */
        quickSwitcher: bool({
            default: true, runtime: 'live', runtimeFlag: 'quickSwitcherEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 77, label: 'Quick switcher (Ctrl/Cmd+K)', badge: 'experimental',
                hint: 'Ctrl+K (Cmd+K on macOS) opens a search box that jumps to any workspace, a recent chat on this server, or a dashboard page. It ignores the key while you type in an editor or input.',
                testId: 'toggle-quick-switcher-enabled',
            },
        }),
        /** Projects shell: a sidebar of projects, their chats and each chat's threads, replacing the classic shell. Off by default. */
        projectsShell: bool({
            default: false, runtime: 'live', runtimeFlag: 'projectsShellEnabled',
            ui: {
                tab: 'appearance', group: 'uiGeneral', order: 78, label: 'New look: Projects', badge: 'preview',
                hint: 'Replaces the dashboard shell with a projects sidebar: each project (a repo, a group of repos, or an empty project you attach repos and folders to) lists its chats, and each chat lists the threads it started. Turn it off to return to the classic look.',
                testId: 'toggle-projects-shell-enabled',
            },
        }),
        /** Gray inline hint that finishes the English word being typed in chat composers. Enabled by default. */
        composerWordHint: bool({
            default: true, runtime: 'live', runtimeFlag: 'composerWordHintEnabled',
            ui: {
                tab: 'appearance', group: 'uiChat', order: 10, label: 'Composer word hint',
                hint: 'Shows a gray inline hint that finishes the English word you are typing in chat composers when only one or two common words match. Runs in the browser; Tab accepts, Esc dismisses.',
                testId: 'toggle-composer-word-hint-enabled',
            },
        }),
        /** Isolated Git worktree execution for Work Item / Ralph launches. Disabled by default. */
        gitWorktreeExecution: bool({
            default: false, runtime: 'live', runtimeFlag: 'gitWorktreeExecutionEnabled',
            ui: {
                tab: 'ai', group: 'aiModes', order: 50, label: 'Git Worktree Execution', badge: 'experimental',
                hint: 'Adds an opt-in "Use isolated Git worktree" option to Work Item and Ralph launches so autonomous coding runs in a per-run worktree while the workspace checkout stays untouched.',
                testId: 'toggle-git-worktree-execution-enabled',
            },
        }),
        /** `ask_user` `sensitive-input` questions: secrets pasted in the desktop dashboard go straight to a sink. Disabled by default. */
        sensitiveInput: bool({
            default: false, runtime: 'live',
            ui: {
                tab: 'browser', group: 'browserAutomation', order: 20, label: 'Sensitive input for ask_user', badge: 'experimental',
                hint: 'Lets the AI ask for a secret (browser login cookies) with an ask_user sensitive-input question. You paste it in the CoC desktop dashboard and it goes straight to the desktop browser; the AI and server only get a count.',
                testId: 'toggle-sensitive-input-enabled',
            },
        }),
        /** VS Code-style multiple editor tabs in the File Explorer. Enabled by default. */
        // One flag covers BOTH async capabilities and host.complete: the LLM call
        // only exists inside an async capability, so a server with async off has no
        // way to reach it and a second flag would have no reachable state of its
        // own. Split them if a use for async-without-the-model ever appears.
        explorerEditorTabs: bool({
            default: true, runtime: 'live', runtimeFlag: 'explorerEditorTabsEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 10, label: 'Explorer editor tabs', badge: 'experimental',
                hint: 'VS Code-style editor tabs in the File Explorer: single-click opens a preview tab, double-click or editing pins it, drag to reorder, and tabs restore per workspace. Off keeps the single preview pane.',
                testId: 'toggle-explorer-editor-tabs-enabled',
            },
        }),
        /** Confirmed permanent Explorer deletion. Disabled by default. */
        explorerDelete: bool({
            default: true, runtime: 'live', runtimeFlag: 'explorerDeleteEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 60, label: 'Explorer deletion', badge: 'experimental',
                hint: 'Allow confirmed permanent file and folder deletion in the owning workspace.',
                testId: 'toggle-explorer-delete-enabled',
            },
        }),
        /** Local Streamable HTTP MCP endpoint at `/mcp` (loopback clients only). Disabled by default. */
        mcpServer: bool({
            default: false, runtime: 'live',
            ui: {
                tab: 'integrations', group: 'infrastructure', order: 40, label: 'Local MCP server',
                hint: 'Serve CoC chat tools to local MCP clients over Streamable HTTP at /mcp on this server\'s port. Loopback clients only.',
                testId: 'toggle-mcp-server-enabled',
            },
        }),
        /** Read-only Git history view for right-panel file tabs. Disabled by default. */
        fileHistory: bool({
            default: false, runtime: 'live', runtimeFlag: 'fileHistoryEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 48, label: 'File history', badge: 'experimental',
                hint: 'Adds a History button to right-panel file tabs. It lists the commits on the current branch that changed the file, following renames, and shows each commit\'s diff for that file. Read-only.',
                testId: 'toggle-file-history-enabled',
            },
        }),
        /** VS Code-style Git blame toggle for right-panel file tabs. Disabled by default. */
        fileBlame: bool({
            default: false, runtime: 'live', runtimeFlag: 'fileBlameEnabled',
            ui: {
                tab: 'appearance', group: 'editorFiles', order: 49, label: 'File blame', badge: 'experimental',
                hint: 'Adds a Blame button to right-panel file tabs. It shows who last changed each line on the current branch; hover for the full commit and click to open it. Unsaved or changed lines show "Not committed yet". Read-only.',
                testId: 'toggle-file-blame-enabled',
            },
        }),
        /** Ctrl/Cmd+1–9 browser-tab switching with held-modifier hints in the right panel. Enabled by default. */
        browserTabShortcuts: bool({
            default: true, runtime: 'live', runtimeFlag: 'browserTabShortcutsEnabled',
            ui: {
                tab: 'browser', group: 'browserPages', order: 20, label: 'Browser tab shortcuts', badge: 'experimental',
                hint: 'Ctrl+1–8 (Cmd on macOS) switch to that right-panel browser tab and Ctrl+9 to the last one. Hold the key to show each tab\'s shortcut.',
                testId: 'toggle-browser-tab-shortcuts-enabled',
            },
        }),
        /** Right-panel web pages opened in a conversation show only while that conversation is selected. Disabled by default. */
        chatScopedBrowserTabs: bool({
            default: false, runtime: 'live', runtimeFlag: 'chatScopedBrowserTabsEnabled',
            ui: {
                tab: 'browser', group: 'browserPages', order: 30, label: 'Conversation browser tabs', badge: 'experimental',
                hint: 'Web pages opened in a conversation show in the right panel only while that conversation is selected. Switching away hides them without closing them; pages opened with no conversation selected stay visible everywhere.',
                testId: 'toggle-chat-scoped-browser-tabs-enabled',
            },
        }),
        /** Desktop browser toolbar star menu with favorites and most-visited sites. Disabled by default. */
        browserFavorites: bool({
            default: false, runtime: 'live', runtimeFlag: 'browserFavoritesEnabled',
            ui: {
                tab: 'browser', group: 'browserPages', order: 40, label: 'Browser favorites', badge: 'experimental',
                hint: 'Adds a star button to the desktop browser toolbar. It saves favorite pages for every workspace and lists your 10 most-visited sites from browser history. Clearing history clears most-visited sites but keeps favorites.',
                testId: 'toggle-browser-favorites-enabled',
            },
        }),
        /** Search engine for non-URL text typed in the browser address bar. Off by default. */
        browserSearchEngine: enumOf({
            values: ['off', 'google', 'bing', 'duckduckgo'], message: "features.browserSearchEngine must be 'off', 'google', 'bing', or 'duckduckgo'",
            default: 'off',
            runtime: 'live',
            runtimeFlag: 'browserSearchEngine',
            ui: {
                tab: 'browser', group: 'browserPages', order: 50, label: 'Address bar search',
                hint: 'Text typed in the browser address bar that is not a web address opens a search with this engine. Off shows an error instead. Links from chats and restored tabs never become searches.',
                control: {
                    type: 'select',
                    options: [
                        { value: 'off', label: 'Off' },
                        { value: 'google', label: 'Google' },
                        { value: 'bing', label: 'Bing' },
                        { value: 'duckduckgo', label: 'DuckDuckGo' },
                    ],
                },
                testId: 'select-browser-search-engine',
            },
        }),
        /** Desktop: open local .html/.htm chat links as a rendered page tab in the right panel. Enabled by default. */
        htmlPageTab: bool({
            default: true, runtime: 'live', runtimeFlag: 'htmlPageTabEnabled',
            ui: {
                tab: 'browser', group: 'browserPages', order: 10, label: 'HTML page tabs',
                hint: 'Desktop app only: clicking a local .html/.htm link in a chat response opens the rendered page in a right-panel tab. When off, the link opens in the source viewer.',
                testId: 'toggle-html-page-tab-enabled',
            },
        }),
        /** Style selector in chat composers. Changes presentation only. Enabled by default. */
        chatStyleSelector: bool({
            default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'chatStyleSelectorEnabled',
            ui: {
                tab: 'chat', group: 'aiModes', order: 45, label: 'Chat style selector', badge: 'experimental',
                hint: 'Adds a Style chip (Human / Direct / Terse / Structured) beside Effort in chat composers. Style changes how the response is written — not the model, effort, tools, or permissions.',
                testId: 'toggle-chat-style-selector-enabled',
            },
        }),
        /** Switch concrete providers between idle follow-up turns. Disabled by default. */
        chatProviderSwitching: bool({
            default: false, runtime: 'live', runtimeFlag: 'chatProviderSwitchingEnabled',
            ui: {
                tab: 'chat', group: 'aiModes', order: 46, label: 'Follow-up provider switching', badge: 'experimental',
                hint: 'Allow idle Ask and Autopilot conversations to continue with a different concrete AI provider.',
                testId: 'toggle-chat-provider-switching-enabled',
            },
        }),
        /** Compact delegated-result cards in chat. Presentation only, disabled by default. */
        sentinelResultCards: bool({
            default: true, runtime: 'live', runtimeFlag: 'sentinelResultCardsEnabled',
            ui: {
                tab: 'appearance', group: 'uiChat', order: 40, label: 'Sentinel result cards', badge: 'experimental',
                hint: 'Show delegated job results as collapsed cards. Presentation only; results still require assessment and grant no new authorization.',
                testId: 'toggle-sentinel-result-cards-enabled',
            },
        }),
        /** Style new conversations start on, server-wide. `'default'` injects no style instruction. */
        // Deliberately has no `ui` block: the control lives on the Chat Style card
        // in the Chat settings tab (`#admin/settings/chat`), not on the
        // Features card. Validation, the default, and the `defaultChatStyle`
        // runtime flag are still driven from here.
        defaultChatStyle: enumOf({
            values: CHAT_STYLES, message: `features.defaultChatStyle must be one of ${CHAT_STYLES.join(', ')}`,
            default: 'default',
            runtime: 'live',
            runtimeFlag: 'defaultChatStyle',
        }),
        /** Admin-edited prompt text per style. An absent key uses the built-in default. */
        // Per-style prompt text, edited on the Chat Style settings section. No
        // `ui` (multiline text has no registry control shape) and no `runtimeFlag`:
        // the text is only ever read server-side when a style is injected, and the
        // admin card hydrates from the resolved config it already fetches.
        chatStylePrompts: typed<ChatStylePromptOverrides>()(setting({
            value: { kind: 'custom', validate: validateChatStylePromptOverrides },
            default: {},
            runtime: 'live',
            normalize: normalizeChatStylePromptOverrides,
        })),
    },
    /** Memory promotion configuration */
    memoryPromotion: {
        batchSize: num({ integer: true, gt: 0, default: 50 }),
        timeoutMs: num({ integer: true, gt: 0, default: 90_000 }),
        model: str({ default: undefined }),
        aiNormalization: {
            enabled: bool({ default: false }),
            timeoutMs: num({ integer: true, gt: 0, default: 60_000 }),
            model: str({ default: undefined }),
        },
    },
    /** Process store configuration */
    store: {
        backend: enumOf({ values: ['file', 'sqlite'], default: 'sqlite', customMerge: true }),
    },
    /** Monitoring configuration */
    monitoring: {
        heapCheck: {
            enabled: bool({ default: true, sourceTracked: false }),
            intervalMs: num({ integer: true, gt: 0, default: 30000, sourceTracked: false }),
            warnThreshold: num({ min: 0, max: 100, default: 70, sourceTracked: false }),
            criticalThreshold: num({ min: 0, max: 100, default: 85, sourceTracked: false }),
        },
    },
    /** Skills configuration */
    skills: {
        /** Auto-update globally-installed bundled skills on serve startup (default: true) */
        autoUpdate: bool({ default: true, sourceTracked: false }),
        /** Bundled skills to auto-install on first serve startup if not already present */
        defaultSkills: typed<string[]>()(custom({ default: [...DEFAULT_BUNDLED_SKILLS], sourceTracked: false })),
        /**
         * Additional global skill-source folders applied across all workspaces.
         * Read-only sources (CoC never installs/deletes into them). Absolute
         * paths or `~`-prefixed home paths.
         */
        globalExtraFolders: typed<string[]>()(custom({ default: [], sourceTracked: false })),
        /**
         * Auto-detect default skill folders (OneDrive/CloudStorage). Default true.
         * Set false to disable all default folder auto-detection.
         */
        autoDetectDefaultFolders: bool({ default: true, sourceTracked: false }),
    },
    /** Work Items configuration */
    workItems: {
        /** Work item hierarchy board feature (Azure DevOps-like Epic/Feature/PBI hierarchy). Enabled by default. */
        hierarchy: {
            enabled: bool({
                default: true, absentFallback: false, runtime: 'live', runtimeFlag: 'workItemsHierarchyEnabled',
                ui: {
                    group: 'workItems', order: 10, label: 'Work Items Hierarchy Board',
                    hint: 'Extends the Work Items tab into an Epic → Feature → PBI → Work Item / Bug hierarchy board.',
                    testId: 'toggle-work-items-hierarchy-enabled',
                },
            }),
        },
        /** Manual external work-item sync. Requires hierarchy mode. Disabled by default. */
        sync: {
            enabled: bool({
                default: false, runtime: 'live', runtimeFlag: 'workItemsSyncEnabled',
                ui: {
                    tab: 'integrations', group: 'workItems', order: 20, label: 'Remote Work Items', badge: 'preview',
                    hint: 'Enables remote provider integration for hierarchy mode: provider status, imports, save-to-provider updates, and background polling. Requires the hierarchy board and never stores provider tokens.',
                    testId: 'toggle-work-items-sync-enabled',
                },
            }),
        },
        /** AI-assisted work item authoring — Create/Improve with AI composer. Disabled by default. */
        aiAuthoring: {
            enabled: bool({
                default: false, runtime: 'live', runtimeFlag: 'workItemsAiAuthoringEnabled',
                ui: {
                    group: 'workItems', order: 30, label: 'Work Items AI Authoring', badge: 'experimental',
                    hint: 'Adds AI-assisted work item creation and improvement to the Work Items tab.',
                    testId: 'toggle-work-items-ai-authoring-enabled',
                },
            }),
        },
        /** Durable Work Items/Goals workflow command-center experience. Disabled by default. */
        workflow: {
            enabled: bool({
                default: false, runtime: 'live', runtimeFlag: 'workItemsWorkflowEnabled',
                ui: {
                    group: 'workItems', order: 40, label: 'Work Items Workflow', badge: 'experimental',
                    hint: 'Enables the durable Work Items/Goals command-center workflow.',
                    testId: 'toggle-work-items-workflow-enabled',
                },
            }),
        },
    },
    /** Effort Tiers configuration — single tier selector replacing model picker + effort pill. Enabled by default. */
    effortLevels: {
        enabled: bool({
            default: true, runtime: 'live', runtimeFlag: 'effortLevelsEnabled',
            ui: {
                tab: 'ai', group: 'aiModes', order: 40, label: 'Effort Tiers', badge: 'experimental',
                hint: 'Use a single Very Low / Low / Medium / High effort selector in chat composers instead of separate model and reasoning-effort controls. Configure tier mappings per provider on the AI Provider page; turn this off to use the legacy controls.',
                testId: 'toggle-effort-levels-enabled',
            },
        }),
    },
} as const;
