/**
 * Resolves CLI configuration from config files and environment variables.
 * Configuration file: ~/.coc/config.yaml
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import yaml from 'js-yaml';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ChatStyle } from '@plusplusoneplusplus/coc-client';
import { validateConfigWithSchema } from './config/schema';
import type { ChatStylePromptOverrides } from './config/chat-style-prompts';
import { TOP_LEVEL_ADMIN_SETTING_KEYS } from './config/admin-setting-definitions';
import { printWarning } from './logger';
import {
    CONFIG_NAMESPACE_SOURCE_KEYS,
    FILE_ONLY_TOP_LEVEL_LEAVES,
    getNamespaceFieldSource,
    mergeConfigNamespaces,
} from './config/namespace-registry';

// ============================================================================
// Types
// ============================================================================

export type ConcreteAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode';
export type DefaultAgentProvider = ConcreteAgentProvider;
export type AutoProviderRoutingRule = {
    provider: ConcreteAgentProvider;
    enabled?: boolean;
    minimumRemainingPercent?: number;
    weeklyGuard?: {
        enabled?: boolean;
        minimumRemainingPercent?: number;
    };
};
export interface AutoProviderRoutingConfig {
    rules?: AutoProviderRoutingRule[];
    fallbackProvider?: ConcreteAgentProvider;
}
export interface AgentProviderRoutingConfig {
    auto?: AutoProviderRoutingConfig;
}

/**
 * CLI configuration as stored in the config file
 */
export interface CLIConfig {
    /** Default AI model */
    model?: string;
    /** Default parallelism limit */
    parallel?: number;
    /** Default output format */
    output?: 'table' | 'json' | 'csv' | 'markdown';
    /** Auto-approve all AI permission requests */
    approvePermissions?: boolean;
    /** Path to MCP config file */
    mcpConfig?: string;
    /** Default timeout in seconds */
    timeout?: number;
    /** Default AI idle timeout in seconds */
    idleTimeout?: number;
    /** Save CLI run results to process store (default: true) */
    persist?: boolean;
    /** Show report_intent tool calls in conversation views (default: false) */
    showReportIntent?: boolean;
    /** Show the deprecated Plans (Dep.) / Tasks (Dep.) repo sub-tab (default: false) */
    showPlanDepTab?: boolean;
    /** How compact to render tool calls in conversation views: 0=full, 1=compact, 2=minimal, 3=whisper */
    toolCompactness?: 0 | 1 | 2 | 3;
    /** Density of task cards in the activity tab: 'compact' (default) or 'dense' (single-line) */
    taskCardDensity?: 'compact' | 'dense';
    /** Absorb single-line messages between same-category tool groups (default: true) */
    groupSingleLineMessages?: boolean;
    /** Chat settings */
    chat?: {
        followUpSuggestions?: {
            enabled?: boolean;
            count?: number;
        };
        askUser?: {
            enabled?: boolean;
        };
        /**
         * Admin-configured global system prompt injected into user-facing agent
         * sessions across all providers. Empty/unset means no global prompt.
         */
        globalSystemPrompt?: string;
    };
    /** Serve command defaults */
    serve?: {
        port?: number;
        host?: string;
        dataDir?: string;
        theme?: 'auto' | 'light' | 'dark';
        /** Custom display name shown in the dashboard title bar (default: shortened os.hostname()) */
        serverName?: string;
    };
    /** Queue defaults */
    queue?: {
        historyLimit?: number;
        restartPolicy?: 'fail' | 'requeue' | 'requeue-if-retriable';
        restartPickupDelayMs?: number;
        quotaAutoPause?: {
            enabled?: boolean;
            threshold?: number;
            action?: 'autopilot' | 'all';
            respectOverage?: boolean;
        };
    };
    /** Models whitelist configuration */
    models?: {
        enabled?: string[];
        /** Per-model reasoning effort overrides (modelId → effort). */
        reasoningEfforts?: Record<string, string>;
        /** Provider-scoped model settings. */
        providers?: Record<string, {
            enabled?: string[];
            reasoningEfforts?: Record<string, string>;
            /** Per-provider effort-tier mappings (tier → model + reasoningEffort). */
            effortTiers?: {
                'very-low'?: { model: string; reasoningEffort?: string | null };
                low?: { model: string; reasoningEffort?: string | null };
                medium?: { model: string; reasoningEffort?: string | null };
                high?: { model: string; reasoningEffort?: string | null };
            };
        }>;
    };
    /** Logging configuration */
    logging?: LoggingConfig;
    /** Terminal configuration */
    terminal?: {
        enabled?: boolean;
    };
    /** My Work configuration */
    myWork?: {
        enabled?: boolean;
        todayView?: boolean;
    };
    /** My Life configuration */
    myLife?: {
        enabled?: boolean;
    };
    /** Scratchpad configuration */
    scratchpad?: {
        enabled?: boolean;
        layout?: 'horizontal' | 'vertical';
    };
    /** Workflows configuration */
    workflows?: {
        enabled?: boolean;
    };
    /** Pull Requests configuration */
    pullRequests?: {
        enabled?: boolean;
        /** AI-suggested reviews: surfaces a ranked "For You" section in the PR queue. Disabled by default. */
        suggestions?: boolean;
        /** Automatically classify open Team PR diffs. Disabled by default. */
        autoClassifyTeam?: boolean;
    };
    /** Servers configuration (multi-server connection manager). */
    servers?: {
        enabled?: boolean;
    };
    /** Language-server process limits. Each live session is a real OS process. */
    languageServers?: {
        /** Maximum live language-server processes across all workspaces. Default: 24. */
        maxSessions?: number;
        /** Maximum live processes in one workspace. Monorepos may need more than the default 8. */
        maxSessionsPerWorkspace?: number;
    };
    /** Ralph mode configuration (autonomous iterative coding loop). Disabled by default. */
    ralph?: {
        enabled?: boolean;
        finalCheck?: {
            /**
             * Maximum number of automated gap-fix loops to run after the initial
             * implementation loop. Must be a positive integer. Default: 3.
             */
            maxGapFixLoops?: number;
        };
    };
    /** Dedicated For Each mode configuration. Disabled by default. */
    forEach?: {
        enabled?: boolean;
    };
    /** Dedicated Map Reduce mode configuration. Disabled by default. */
    mapReduce?: {
        enabled?: boolean;
    };
    /** Sentinel dispatcher mode in the dashboard picker. Disabled by default. */
    sentinel?: {
        enabled?: boolean;
    };
    /**
     * Dangerous-command guard: screens ask-mode shell commands against a
     * built-in disallow list and asks the user before running a match.
     * Disabled by default.
     */
    dangerousCommandGuard?: {
        enabled?: boolean;
    };
    /** Cron/recurring follow-up subsystem configuration. Disabled by default. */
    cron?: {
        enabled?: boolean;
    };
    /** Dreams review subsystem configuration. Disabled by default. */
    dreams?: {
        enabled?: boolean;
        /** Default provider for idle-triggered Dream runs. Defaults to the global provider when unset. */
        provider?: DefaultAgentProvider;
        /** Default model for idle-triggered Dream runs. Defaults to the provider default when unset. */
        model?: string;
        /** Period between automatic idle dream checks. Default: 5 minutes. */
        idleCheckIntervalMs?: number;
        /** Minimum quiet-window duration before automatic dream analysis may run. Default: 15 minutes. */
        minIdleMs?: number;
        /** Minimum confidence for candidates to become reviewable. Default: 0.85. */
        confidenceThreshold?: number;
        /** Maximum visible candidates accepted from one dream pass. Default: 8. */
        maxCandidates?: number;
        /** Maximum recently completed conversations considered per dream pass. Default: 20. */
        conversationLimit?: number;
        /** Timeout for each read-only analyzer/critic AI request. Default: 60 minutes. */
        timeoutMs?: number;
    };
    /** MCP OAuth support (auto-detect mcp.oauth_required events). Disabled by default. */
    mcpOauth?: {
        enabled?: boolean;
        /**
         * Periodically dedup `~/.copilot/mcp-oauth-config/` and proactively
         * refresh AAD-backed tokens before they expire. Disabled by default.
         */
        autoRefresh?: {
            enabled?: boolean;
        };
    };
    /** Vim-style navigation configuration (hjkl pane focus, j/k message stepping). Disabled by default. */
    vimNavigation?: {
        enabled?: boolean;
    };
    /** Excalidraw diagram support. Disabled by default. */
    excalidraw?: {
        enabled?: boolean;
    };
    /** Chat canvas side panel (AI co-edited markdown documents). Enabled by default. */
    canvas?: {
        enabled?: boolean;
    };
    /** Run discovered Copilot canvas extensions. Disabled by default. */
    canvasExtensions?: {
        enabled?: boolean;
        /** Reuse one saved instance per extension canvas per conversation. Enabled by default. */
        singletonPerSession?: boolean;
    };
    /** Desktop browser control. Disabled by default. */
    browserControl?: { enabled?: boolean; framesEnabled?: boolean; richPasteEnabled?: boolean; backgroundEnabled?: boolean; navigationApprovalEnabled?: boolean; humanTakeoverEnabled?: boolean; cursorOverlayEnabled?: boolean; demoRecordingEnabled?: boolean; annotationEnabled?: boolean };
    /** Target for native Azure CLI IC3 own-user Ask commands. */
    teamsIc3OwnCommands?: {
        workspaceId?: string;
    };
    teamsRouting?: {
        workspaceId?: string;
    };
    /** Execution target and dispatcher for own-user Teams Robot reactions. */
    teamsReactionDelegation?: {
        workspaceId?: string;
        dispatcherSkill?: string;
    };
    teamsOutboundCompliance?: {
        prompt?: string;
    };
    /** Kusto query canvas (interactive KQL query + charts). Disabled by default. */
    kusto?: {
        enabled?: boolean;
        azureCli?: {
            account?: string;
            tenant?: string;
            subscription?: string;
        };
    };
    /** `system_one` LLM tool (quick Copilot-backed decisions over chat context). Enabled by default. */
    LLMToolSystemOne?: {
        enabled?: boolean;
    };
    /** Container default agent — smart routing session. Disabled by default. */
    containerDefaultAgent?: {
        enabled?: boolean;
    };
    /** Auto agent provider routing configuration. */
    agentProviderRouting?: AgentProviderRoutingConfig;
    /** Codex SDK provider support. Disabled by default. */
    codex?: {
        enabled?: boolean;
    };
    /** Claude Code SDK provider support. Disabled by default. */
    claude?: {
        enabled?: boolean;
    };
    /** OpenCode SDK provider support. Disabled by default. */
    opencode?: {
        enabled?: boolean;
    };
    /**
     * Concrete default AI provider when Auto routing is disabled.
     * Per-chat provider selection overrides this value.
     */
    defaultProvider?: DefaultAgentProvider;
    /** One-shot Copilot transport; credentials follow the Copilot CLI. */
    copilot?: { transformTransport?: 'sdk' | 'direct' };
    /** Development feature flags. */
    features?: {
        autoMemoryPromotion?: boolean;
        focusedDiff?: boolean;
        /** Direct commit SHA lookup in the Git tab. Disabled by default. */
        gitCommitLookup?: boolean;
        /** Cross-clone cherry-pick transfer UI in the Git tab. Enabled by default. */
        gitCrossCloneCherryPick?: boolean;
        /** Searchable changed-file navigation from diff headers. Enabled by default. */
        diffFilePicker?: boolean;
        /** Full-content search across changed files in multi-file reviews. Disabled by default. */
        diffContentSearch?: boolean;
        /** Classic/Editor engine switch in file diff toolbars. Disabled by default; off means the Editor engine. */
        diffEngineToggle?: boolean;
        /** Drag/drop session-context attachments in chat composers. Disabled by default. */
        sessionContextAttachments?: boolean;
        /** Chat Pad sticky note and the `pad_set` LLM tool. Disabled by default. */
        chatPad?: boolean;
        /** Commit chat bottom-right lens placement on desktop commit-review surfaces. Disabled by default. */
        commitChatLens?: boolean;
        /** Dormant mode for the lens when the cursor leaves: 'ghost' fades to near-transparent, 'pill' collapses to a compact pill, 'ghost-then-pill' fades then auto-collapses to the pill after 15s. Defaults to 'ghost'. */
        commitChatLensDormantMode?: 'ghost' | 'pill' | 'ghost-then-pill';
        /** Auto agent provider routing in Admin -> AI Provider. Disabled by default. */
        autoAgentProviderRouting?: boolean;
        /** Multi-agent Ralph grilling experience. Disabled by default. */
        ralphMultiAgentGrill?: boolean;
        /** Read-only native Copilot/Codex/Claude CLI sessions tab. Disabled by default. */
        nativeCliSessions?: boolean;
        teamsBridgeObservability?: boolean;
        teamsAiAnswerRelay?: boolean;
        teamsMessageReaction?: boolean;
        /** Own-user @coc prompts start Ask chats. Disabled by default. */
        teamsIc3OwnCommands?: boolean;
        /** Own-user Robot reactions delegate separate Ask jobs. Disabled by default. */
        teamsReactionDelegation?: boolean;
        teamsOutboundCompliance?: boolean;
        /** Optional Sentinel next actions and click-to-send. Enabled by default. */
        sentinelNextSteps?: boolean;
        /** Inline Sentinel target context discovery. Enabled by default. */
        sentinelTargetAutocomplete?: boolean;
        /** Native prerequisite authoring and admission. Enabled by default. */
        sentinelTodoDependencies?: boolean;
        sentinelTodoCategories?: boolean;
        /** Typed display-only external references on Sentinel items. Enabled by default. */
        sentinelTodoExternalReferences?: boolean;
        /** Inline Notes editing in Sentinel To-do details. Enabled by default. */
        sentinelTodoInlineNotes?: boolean;
        /** Sentinel Coda, the built-in to-do review (visible evidence checks, cron). Enabled by default. */
        sentinelTodoScrubber?: boolean;
        /** Sentinel Refrains: scheduled and on-demand prompts. Enabled by default. */
        sentinelTodoJobs?: boolean;
        /** Per-chat Sentinel additional instructions editor and context injection. Enabled by default. */
        sentinelAdditionalInstructions?: boolean;
        /** `run_tool_script` LLM tool: model-written scripts that call CoC tools. Enabled by default. */
        toolScripting?: boolean;
        /** Allow scripts to call workspace MCP servers. Requires toolScripting; default on. */
        toolScriptingMcp?: boolean;
        /** Read-only `query_pull_request` LLM tool (GitHub / Azure DevOps PRs). Disabled by default. */
        queryPullRequestTool?: boolean;
        sentinelPrOutcomeWake?: boolean;
        /** Return each tracked Sentinel post-mode turn result to the Sentinel. Enabled by default. */
        sentinelFollowUpResults?: boolean;
        /** Return new remote Sentinel requests by polling durable destination receipts. Default on. */
        sentinelRemoteResults?: boolean;
        sentinelTodoDateTimeTriggers?: boolean;
        sentinelDesktopMirror?: boolean;
        botManagedConversations?: boolean;
        /** Quick Ask side-notes on assistant chat turns (select → ✨ Ask AI → 💡 bubble). Disabled by default. */
        quickAskSidenotes?: boolean;
        /** Ingest and embed a local PDF when a lone arXiv link is pasted into Notes. Disabled by default. */
        arxivPaperIngest?: boolean;
        /** Sliding scope switcher (My Work · My Life · active workspace) in the remote-first header. Disabled by default. */
        scopeSwitcher?: boolean;
        /** Pinned repos / repo groups as their own segments inside the scope slide switcher. Disabled by default. */
        pinnedScopes?: boolean;
        /** Only one repo group may grant writable membership to a shared root. Disabled by default. */
        repoGroupExclusiveWriter?: boolean;
        /** Repo-group Workspace chat list aggregates group-owned and member chats. Disabled by default. */
        repoGroupAggregatedChats?: boolean;
        /** Schedule management inside the chat-list "Scheduled" slide (definitions list + right-pane create/edit), retiring the Schedules tab. Enabled by default. */
        schedulesInScheduledSlide?: boolean;
        /** User-created chat folders in the chat list (manual organizing layer over chat/task rows). Disabled by default. */
        chatFolders?: boolean;
        /** Manual sidebar data refresh on the collapsed workspace rail. Enabled by default. */
        railManualRefresh?: boolean;
        /** Desktop Admin selector for configuring a registered remote CoC server. Enabled by default. */
        adminMachineSwitch?: boolean;
        /** Admin and provider-quota shortcuts on the collapsed workspace rail. Enabled by default. */
        railStatusActions?: boolean;
        schedulerDelayHint?: boolean;
        /** Gray inline hint that finishes the English word being typed in chat composers. Enabled by default. */
        composerWordHint?: boolean;
        /** Isolated Git worktree execution for Work Item / Ralph launches. Disabled by default. */
        gitWorktreeExecution?: boolean;
        /** `ask_user` `sensitive-input` questions: secrets pasted in the desktop dashboard go straight to a sink. Disabled by default. */
        sensitiveInput?: boolean;
        /** VS Code-style multiple editor tabs in the File Explorer. Enabled by default. */
        explorerEditorTabs?: boolean;
        /** Confirmed permanent Explorer deletion. Disabled by default. */
        explorerDelete?: boolean;
        /** Local Streamable HTTP MCP endpoint at `/mcp` (loopback clients only). Disabled by default. */
        mcpServer?: boolean;
        /** Rendered Markdown preview in unified right-panel file tabs. Enabled by default. */
        markdownPanelPreview?: boolean;
        /** Two-pane source file split in the unified right panel. Enabled by default. */
        panelSourceSplit?: boolean;
        panelTabReordering?: boolean;
        panelTabGroups?: boolean;
        /** "Open in Explorer" under a right-panel file tab's binary placeholder. Enabled by default. */
        binaryFileReveal?: boolean;
        /** Read-only Git history view for right-panel file tabs. Disabled by default. */
        fileHistory?: boolean;
        /** VS Code-style Git blame toggle for right-panel file tabs. Disabled by default. */
        fileBlame?: boolean;
        /** Ctrl/Cmd+1–9 browser-tab switching with held-modifier hints in the right panel. Enabled by default. */
        browserTabShortcuts?: boolean;
        /** Right-panel web pages opened in a conversation show only while that conversation is selected. Disabled by default. */
        chatScopedBrowserTabs?: boolean;
        /** Desktop browser toolbar star menu with favorites and most-visited sites. Disabled by default. */
        browserFavorites?: boolean;
        /** Search engine for non-URL text typed in the browser address bar. Off by default. */
        browserSearchEngine?: 'off' | 'google' | 'bing' | 'duckduckgo';
        /** Desktop: open local .html/.htm chat links as a rendered page tab in the right panel. Enabled by default. */
        htmlPageTab?: boolean;
        /** Style selector in chat composers. Changes presentation only. Enabled by default. */
        chatStyleSelector?: boolean;
        /** Switch concrete providers between idle follow-up turns. Disabled by default. */
        chatProviderSwitching?: boolean;
        /** Load chat history in turn-count pages. Enabled by default. */
        chatHistoryPaging?: boolean;
        /** Compact delegated-result cards in chat. Presentation only, disabled by default. */
        sentinelResultCards?: boolean;
        /** Style new conversations start on, server-wide. `'default'` injects no style instruction. */
        defaultChatStyle?: ChatStyle;
        /** Admin-edited prompt text per style. An absent key uses the built-in default. */
        chatStylePrompts?: ChatStylePromptOverrides;
    };
    /** Memory promotion configuration */
    memoryPromotion?: {
        batchSize?: number;
        timeoutMs?: number;
        model?: string;
        aiNormalization?: {
            enabled?: boolean;
            timeoutMs?: number;
            model?: string;
        };
    };
    /** Process store configuration */
    store?: {
        backend?: 'file' | 'sqlite';
    };
    /** Monitoring configuration */
    monitoring?: {
        heapCheck?: {
            enabled?: boolean;
            intervalMs?: number;
            warnThreshold?: number;
            criticalThreshold?: number;
        };
    };
    /** Skills configuration */
    skills?: {
        /** Auto-update globally-installed bundled skills on serve startup (default: true) */
        autoUpdate?: boolean;
        /** Bundled skills to auto-install on first serve startup if not already present */
        defaultSkills?: string[];
        /**
         * Additional global skill-source folders applied across all workspaces.
         * Read-only sources (CoC never installs/deletes into them). Absolute
         * paths or `~`-prefixed home paths.
         */
        globalExtraFolders?: string[];
        /**
         * Auto-detect default skill folders (OneDrive/CloudStorage). Default true.
         * Set false to disable all default folder auto-detection.
         */
        autoDetectDefaultFolders?: boolean;
    };
    /** Work Items configuration */
    workItems?: {
        /** Work item hierarchy board feature (Azure DevOps-like Epic/Feature/PBI hierarchy). Enabled by default. */
        hierarchy?: {
            enabled?: boolean;
        };
        /** Manual external work-item sync. Requires hierarchy mode. Disabled by default. */
        sync?: {
            enabled?: boolean;
        };
        /** AI-assisted work item authoring — Create/Improve with AI composer. Disabled by default. */
        aiAuthoring?: {
            enabled?: boolean;
        };
        /** Durable Work Items/Goals workflow command-center experience. Disabled by default. */
        workflow?: {
            enabled?: boolean;
        };
    };
    /** Effort Tiers configuration — single tier selector replacing model picker + effort pill. Enabled by default. */
    effortLevels?: {
        enabled?: boolean;
    };
}

// ============================================================================
// Logging Types
// ============================================================================

/** Per-store logging overrides */
export interface LoggingStoreConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    file?: boolean;
}

/** Logging section of the config file */
export interface LoggingConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    /** Log file directory, default '~/.coc/logs' */
    dir?: string;
    /** 'auto' = true if TTY, true/false to force */
    pretty?: 'auto' | boolean;
    stores?: {
        [store: string]: LoggingStoreConfig | undefined;
    };
}

/** Fully resolved logging configuration with defaults applied */
export interface ResolvedLoggingConfig {
    /** Effective log level */
    level: string;
    /** Log file directory. No file logging when undefined. */
    dir?: string;
    /** Pretty mode: 'auto' means use TTY detection at logger creation time */
    pretty: 'auto' | boolean;
    /** Per-store level/file overrides */
    stores: {
        [store: string]: LoggingStoreConfig | undefined;
    };
}

/**
 * Resolved CLI configuration with all defaults applied
 */
export interface ResolvedCLIConfig {
    model?: string;
    parallel: number;
    output: 'table' | 'json' | 'csv' | 'markdown';
    approvePermissions: boolean;
    mcpConfig?: string;
    timeout?: number;
    idleTimeout?: number;
    persist: boolean;
    showReportIntent: boolean;
    showPlanDepTab: boolean;
    toolCompactness: 0 | 1 | 2 | 3;
    taskCardDensity: 'compact' | 'dense';
    groupSingleLineMessages: boolean;
    chat: {
        followUpSuggestions: {
            enabled: boolean;
            count: number;
        };
        askUser: {
            enabled: boolean;
        };
        /**
         * Admin-configured global system prompt injected into user-facing agent
         * sessions across all providers. Absent when no global prompt is set.
         */
        globalSystemPrompt?: string;
    };
    serve?: {
        port: number;
        host: string;
        dataDir: string;
        theme: 'auto' | 'light' | 'dark';
        serverName?: string;
    };
    queue?: {
        historyLimit?: number;
        restartPolicy?: 'fail' | 'requeue' | 'requeue-if-retriable';
        restartPickupDelayMs?: number;
        quotaAutoPause?: {
            enabled: boolean;
            threshold: number;
            action: 'autopilot' | 'all';
            respectOverage: boolean;
        };
    };
    /** Models whitelist — list of enabled model IDs */
    models?: {
        enabled?: string[];
        /** Per-model reasoning effort overrides (modelId → effort). */
        reasoningEfforts?: Record<string, string>;
        /** Provider-scoped model settings. */
        providers?: Record<string, {
            enabled?: string[];
            reasoningEfforts?: Record<string, string>;
            /** Per-provider effort-tier mappings (tier → model + reasoningEffort). */
            effortTiers?: {
                'very-low'?: { model: string; reasoningEffort?: string | null };
                low?: { model: string; reasoningEffort?: string | null };
                medium?: { model: string; reasoningEffort?: string | null };
                high?: { model: string; reasoningEffort?: string | null };
            };
        }>;
    };
    /** Logging config passed through from file (not fully resolved — use resolveLoggingConfig) */
    logging?: LoggingConfig;
    /** Terminal configuration */
    terminal: {
        enabled: boolean;
    };
    /** My Work configuration */
    myWork: {
        enabled: boolean;
        todayView: boolean;
    };
    /** My Life configuration */
    myLife: {
        enabled: boolean;
    };
    /** Scratchpad configuration */
    scratchpad: {
        enabled: boolean;
        layout: 'horizontal' | 'vertical';
    };
    /** Workflows configuration */
    workflows: {
        enabled: boolean;
    };
    /** Pull Requests configuration */
    pullRequests: {
        enabled: boolean;
        suggestions: boolean;
        autoClassifyTeam: boolean;
    };
    /** Servers configuration (multi-server connection manager). */
    servers: {
        enabled: boolean;
    };
    /** Language-server process limits. Each live session is a real OS process. */
    languageServers: {
        /** Maximum live language-server processes across all workspaces. Default: 24. */
        maxSessions: number;
        /** Maximum live processes in one workspace. Monorepos may need more than the default 8. */
        maxSessionsPerWorkspace: number;
    };
    /** Ralph orchestration mode configuration. */
    ralph: {
        enabled: boolean;
        finalCheck: {
            /** Maximum automated gap-fix loops after the initial loop. Default: 3. */
            maxGapFixLoops: number;
        };
    };
    /** Dedicated For Each mode configuration. */
    forEach: {
        enabled: boolean;
    };
    /** Dedicated Map Reduce mode configuration. */
    mapReduce: {
        enabled: boolean;
    };
    /** Sentinel dispatcher mode in the dashboard picker. */
    sentinel: {
        enabled: boolean;
    };
    /** Dangerous-command guard for ask-mode shell commands. */
    dangerousCommandGuard: {
        enabled: boolean;
    };
    /** Cron/recurring follow-up subsystem configuration. */
    cron: {
        enabled: boolean;
    };
    /** Dreams review subsystem configuration. */
    dreams: {
        enabled: boolean;
        provider?: DefaultAgentProvider;
        model?: string;
        idleCheckIntervalMs: number;
        minIdleMs: number;
        confidenceThreshold: number;
        maxCandidates: number;
        conversationLimit: number;
        timeoutMs: number;
    };
    /** MCP OAuth subsystem configuration. */
    mcpOauth: {
        enabled: boolean;
        autoRefresh: {
            enabled: boolean;
        };
    };
    /** Vim-style navigation configuration. */
    vimNavigation: {
        enabled: boolean;
    };
    /** Excalidraw diagram support. */
    excalidraw: {
        enabled: boolean;
    };
    /** Chat canvas side panel (AI co-edited markdown documents). */
    canvas: {
        enabled: boolean;
    };
    /** Run discovered Copilot canvas extensions. */
    canvasExtensions: {
        enabled: boolean;
        singletonPerSession: boolean;
    };
    /** Desktop browser control. */
    browserControl: { enabled: boolean; framesEnabled: boolean; richPasteEnabled: boolean; backgroundEnabled: boolean; navigationApprovalEnabled: boolean; humanTakeoverEnabled: boolean; cursorOverlayEnabled: boolean; demoRecordingEnabled: boolean; annotationEnabled: boolean };
    teamsIc3OwnCommands: {
        workspaceId: string;
    };
    teamsRouting: {
        workspaceId: string;
    };
    teamsReactionDelegation: {
        workspaceId: string;
        dispatcherSkill: string;
    };
    teamsOutboundCompliance: {
        prompt: string;
    };
    /** Kusto query canvas (interactive KQL query + charts). */
    kusto: {
        enabled: boolean;
        azureCli: {
            account: string;
            tenant: string;
            subscription: string;
        };
    };
    /** `system_one` LLM tool (quick Copilot-backed decisions over chat context). */
    LLMToolSystemOne: {
        enabled: boolean;
    };
    /** Container default agent — smart routing session. */
    containerDefaultAgent: {
        enabled: boolean;
    };
    /** Auto agent provider routing configuration. */
    agentProviderRouting: {
        auto: {
            rules: {
                provider: ConcreteAgentProvider;
                enabled: boolean;
                minimumRemainingPercent: number;
                weeklyGuard: {
                    enabled: boolean;
                    minimumRemainingPercent: number;
                };
            }[];
            fallbackProvider: ConcreteAgentProvider;
        };
    };
    /** Codex SDK provider support. Disabled by default. */
    codex: {
        enabled: boolean;
    };
    /** Claude Code SDK provider support. Disabled by default. */
    claude: {
        enabled: boolean;
    };
    /** OpenCode SDK provider support. Disabled by default. */
    opencode: {
        enabled: boolean;
    };
    /**
     * Concrete default AI provider when Auto routing is disabled.
     * Per-chat provider selection overrides this value.
     */
    defaultProvider: DefaultAgentProvider;
    copilot: { transformTransport: 'sdk' | 'direct' };
    /** Development feature flags. */
    features: {
        autoMemoryPromotion: boolean;
        focusedDiff: boolean;
        /** Direct commit SHA lookup in the Git tab. Disabled by default. */
        gitCommitLookup: boolean;
        /** Cross-clone cherry-pick transfer UI in the Git tab. Enabled by default. */
        gitCrossCloneCherryPick: boolean;
        /** Searchable changed-file navigation from diff headers. Enabled by default. */
        diffFilePicker: boolean;
        /** Full-content search across changed files in multi-file reviews. Disabled by default. */
        diffContentSearch: boolean;
        /** Classic/Editor engine switch in file diff toolbars. Disabled by default; off means the Editor engine. */
        diffEngineToggle: boolean;
        /** Drag/drop session-context attachments in chat composers. Disabled by default. */
        sessionContextAttachments: boolean;
        /** Chat Pad sticky note and the `pad_set` LLM tool. Disabled by default. */
        chatPad: boolean;
        /** Commit chat bottom-right lens placement on desktop commit-review surfaces. Disabled by default. */
        commitChatLens: boolean;
        /** Dormant mode for the lens when the cursor leaves: 'ghost' fades to near-transparent, 'pill' collapses to a compact pill, 'ghost-then-pill' fades then auto-collapses to the pill after 15s. Defaults to 'ghost'. */
        commitChatLensDormantMode: 'ghost' | 'pill' | 'ghost-then-pill';
        /** Auto agent provider routing in Admin -> AI Provider. Disabled by default. */
        autoAgentProviderRouting: boolean;
        /** Multi-agent Ralph grilling experience. Disabled by default. */
        ralphMultiAgentGrill: boolean;
        /** Read-only native Copilot/Codex/Claude CLI sessions tab. Disabled by default. */
        nativeCliSessions: boolean;
        teamsBridgeObservability: boolean;
        teamsAiAnswerRelay: boolean;
        teamsMessageReaction: boolean;
        teamsIc3OwnCommands: boolean;
        teamsReactionDelegation: boolean;
        teamsOutboundCompliance: boolean;
        sentinelNextSteps: boolean;
        sentinelTargetAutocomplete: boolean;
        sentinelTodoDependencies: boolean;
        sentinelTodoCategories: boolean;
        sentinelTodoExternalReferences: boolean;
        /** Inline Notes editing in Sentinel To-do details. Enabled by default. */
        sentinelTodoInlineNotes: boolean;
        /** Sentinel Coda, the built-in to-do review (visible evidence checks, cron). Enabled by default. */
        sentinelTodoScrubber: boolean;
        /** Sentinel Refrains: scheduled and on-demand prompts. Enabled by default. */
        sentinelTodoJobs: boolean;
        /** Per-chat Sentinel additional instructions editor and context injection. Enabled by default. */
        sentinelAdditionalInstructions: boolean;
        /** `run_tool_script` LLM tool: model-written scripts that call CoC tools. Enabled by default. */
        toolScripting: boolean;
        /** Allow scripts to call workspace MCP servers. Requires toolScripting; default on. */
        toolScriptingMcp: boolean;
        /** Read-only `query_pull_request` LLM tool (GitHub / Azure DevOps PRs). Disabled by default. */
        queryPullRequestTool: boolean;
        sentinelPrOutcomeWake: boolean;
        /** Return each tracked Sentinel post-mode turn result to the Sentinel. Enabled by default. */
        sentinelFollowUpResults: boolean;
        sentinelRemoteResults: boolean;
        sentinelTodoDateTimeTriggers: boolean;
        sentinelDesktopMirror: boolean;
        botManagedConversations: boolean;
        /** Quick Ask side-notes on assistant chat turns (select → ✨ Ask AI → 💡 bubble). Enabled by default. */
        quickAskSidenotes: boolean;
        /** Ingest and embed a local PDF when a lone arXiv link is pasted into Notes. Disabled by default. */
        arxivPaperIngest: boolean;
        /** Sliding scope switcher (My Work · My Life · active workspace) in the remote-first header. Enabled by default. */
        scopeSwitcher: boolean;
        /** Pinned repos / repo groups as their own segments inside the scope slide switcher. Disabled by default. */
        pinnedScopes: boolean;
        repoGroupExclusiveWriter: boolean;
        /** Repo-group Workspace chat list aggregates group-owned and member chats. Disabled by default. */
        repoGroupAggregatedChats: boolean;
        /** Schedule management inside the chat-list "Scheduled" slide (definitions list + right-pane create/edit), retiring the Schedules tab. Enabled by default. */
        schedulesInScheduledSlide: boolean;
        /** User-created chat folders in the chat list (manual organizing layer over chat/task rows). Disabled by default. */
        chatFolders: boolean;
        /** Manual sidebar data refresh on the collapsed workspace rail. Disabled by default. */
        railManualRefresh: boolean;
        /** Desktop Admin selector for configuring a registered remote CoC server. Enabled by default. */
        adminMachineSwitch: boolean;
        /** Admin and provider-quota shortcuts on the collapsed workspace rail. Disabled by default. */
        railStatusActions: boolean;
        schedulerDelayHint: boolean;
        /** Gray inline hint that finishes the English word being typed in chat composers. Enabled by default. */
        composerWordHint: boolean;
        /** Isolated Git worktree execution for Work Item / Ralph launches. Disabled by default. */
        gitWorktreeExecution: boolean;
        /** `ask_user` `sensitive-input` questions: secrets pasted in the desktop dashboard go straight to a sink. Disabled by default. */
        sensitiveInput: boolean;
        /** VS Code-style multiple editor tabs in the File Explorer. Enabled by default. */
        explorerEditorTabs: boolean;
        /** Confirmed permanent Explorer deletion. Disabled by default. */
        explorerDelete: boolean;
        /** Local Streamable HTTP MCP endpoint at `/mcp` (loopback clients only). Disabled by default. */
        mcpServer: boolean;
        /** Rendered Markdown preview in unified right-panel file tabs. Enabled by default. */
        markdownPanelPreview: boolean;
        /** Two-pane source file split in the unified right panel. Enabled by default. */
        panelSourceSplit: boolean;
        panelTabReordering: boolean;
        panelTabGroups: boolean;
        /** "Open in Explorer" under a right-panel file tab's binary placeholder. Enabled by default. */
        binaryFileReveal: boolean;
        /** Read-only Git history view for right-panel file tabs. Disabled by default. */
        fileHistory: boolean;
        /** VS Code-style Git blame toggle for right-panel file tabs. Disabled by default. */
        fileBlame: boolean;
        /** Ctrl/Cmd+1–9 browser-tab switching with held-modifier hints in the right panel. Enabled by default. */
        browserTabShortcuts: boolean;
        /** Right-panel web pages opened in a conversation show only while that conversation is selected. Disabled by default. */
        chatScopedBrowserTabs: boolean;
        /** Desktop browser toolbar star menu with favorites and most-visited sites. Disabled by default. */
        browserFavorites: boolean;
        /** Search engine for non-URL text typed in the browser address bar. Off by default. */
        browserSearchEngine: 'off' | 'google' | 'bing' | 'duckduckgo';
        /** Desktop: open local .html/.htm chat links as a rendered page tab in the right panel. Enabled by default. */
        htmlPageTab: boolean;
        /** Style selector in chat composers. Changes presentation only. Enabled by default. */
        chatStyleSelector: boolean;
        /** Switch concrete providers between idle follow-up turns. Disabled by default. */
        chatProviderSwitching: boolean;
        /** Load chat history in turn-count pages. Enabled by default. */
        chatHistoryPaging: boolean;
        sentinelResultCards: boolean;
        /** Style new conversations start on, server-wide. `'default'` injects no style instruction. */
        defaultChatStyle: ChatStyle;
        /** Admin-edited prompt text per style. An absent key uses the built-in default. */
        chatStylePrompts: ChatStylePromptOverrides;
    };
    /** Memory promotion configuration */
    memoryPromotion: {
        batchSize: number;
        timeoutMs: number;
        model?: string;
        aiNormalization: {
            enabled: boolean;
            timeoutMs: number;
            model?: string;
        };
    };
    /** Process store configuration */
    store: {
        backend: 'sqlite';
    };
    /** Monitoring configuration */
    monitoring: {
        heapCheck: {
            enabled: boolean;
            intervalMs: number;
            warnThreshold: number;
            criticalThreshold: number;
        };
    };
    /** Skills configuration */
    skills: {
        /** Auto-update globally-installed bundled skills on serve startup */
        autoUpdate: boolean;
        /** Bundled skills to auto-install on first serve startup if not already present */
        defaultSkills: string[];
        /**
         * Additional global skill-source folders applied across all workspaces.
         * Read-only sources (CoC never installs/deletes into them). Absolute
         * paths or `~`-prefixed home paths.
         */
        globalExtraFolders: string[];
        /** Auto-detect default skill folders (OneDrive/CloudStorage). */
        autoDetectDefaultFolders: boolean;
    };
    /** Work Items configuration */
    workItems: {
        /** Work item hierarchy board feature. */
        hierarchy: {
            enabled: boolean;
        };
        /** Manual external work-item sync feature. Requires hierarchy mode. */
        sync: {
            enabled: boolean;
        };
        /** AI-assisted work item authoring feature. */
        aiAuthoring: {
            enabled: boolean;
        };
        /** Durable Work Items/Goals workflow command-center feature. */
        workflow: {
            enabled: boolean;
        };
    };
    /** Effort Tiers configuration — single tier selector replacing model picker + effort pill. */
    effortLevels: {
        enabled: boolean;
    };
}

// ============================================================================
// Constants
// ============================================================================

/** CoC directory name under home */
export const COC_DIR = '.coc';

/** Default configuration file name (within COC_DIR) */
export const CONFIG_FILE_NAME = 'config.yaml';

/**
 * Bundled skills that `coc serve` auto-installs into `~/.coc/skills/` on first
 * startup when they are not already present. Single source of truth — referenced
 * by `DEFAULT_CONFIG` and the `resolveConfig` fallback.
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

export const DEFAULT_CONFIG: ResolvedCLIConfig = {
    parallel: 5,
    output: 'table',
    approvePermissions: false,
    persist: true,
    showReportIntent: false,
    showPlanDepTab: false,
    toolCompactness: 3,
    taskCardDensity: 'dense',
    groupSingleLineMessages: true,
    chat: {
        followUpSuggestions: {
            enabled: true,
            count: 3,
        },
        askUser: {
            enabled: true,
        },
    },
    serve: {
        port: 4000,
        host: '127.0.0.1',
        dataDir: '~/.coc',
        theme: 'auto',
    },
    terminal: {
        enabled: true,
    },
    myWork: {
        enabled: false,
        todayView: false,
    },
    myLife: {
        enabled: false,
    },
    scratchpad: {
        enabled: true,
        layout: 'vertical',
    },
    workflows: {
        enabled: false,
    },
    pullRequests: {
        enabled: true,
        suggestions: false,
        autoClassifyTeam: false,
    },
    servers: {
        enabled: true,
    },
    languageServers: {
        maxSessions: 24,
        maxSessionsPerWorkspace: 8,
    },
    ralph: {
        enabled: false,
        finalCheck: {
            maxGapFixLoops: 3,
        },
    },
    forEach: {
        enabled: false,
    },
    mapReduce: {
        enabled: false,
    },
    sentinel: {
        enabled: false,
    },
    dangerousCommandGuard: {
        enabled: false,
    },
    cron: {
        enabled: true,
    },
    dreams: {
        enabled: false,
        provider: undefined,
        model: undefined,
        idleCheckIntervalMs: 5 * 60 * 1000,
        minIdleMs: 15 * 60 * 1000,
        confidenceThreshold: 0.85,
        maxCandidates: 8,
        conversationLimit: 20,
        timeoutMs: 3_600_000,
    },
    mcpOauth: {
        enabled: false,
        autoRefresh: {
            enabled: false,
        },
    },
    vimNavigation: {
        enabled: false,
    },
    excalidraw: {
        enabled: false,
    },
    canvas: {
        enabled: true,
    },
    canvasExtensions: {
        enabled: false,
        singletonPerSession: true,
    },
    kusto: {
        enabled: false,
        azureCli: { account: '', tenant: '', subscription: '' },
    },
    browserControl: { enabled: false, framesEnabled: true, richPasteEnabled: true, backgroundEnabled: true, navigationApprovalEnabled: true, humanTakeoverEnabled: false, cursorOverlayEnabled: true, demoRecordingEnabled: false, annotationEnabled: true },
    teamsIc3OwnCommands: { workspaceId: '' },
    teamsRouting: { workspaceId: '' },
    teamsReactionDelegation: { workspaceId: '', dispatcherSkill: '' },
    teamsOutboundCompliance: { prompt: '' },
    LLMToolSystemOne: {
        enabled: true,
    },
    containerDefaultAgent: {
        enabled: false,
    },
    agentProviderRouting: {
        auto: {
            rules: [
                {
                    provider: 'claude',
                    enabled: true,
                    minimumRemainingPercent: 33,
                    weeklyGuard: {
                        enabled: true,
                        minimumRemainingPercent: 33,
                    },
                },
                {
                    provider: 'codex',
                    enabled: true,
                    minimumRemainingPercent: 33,
                    weeklyGuard: {
                        enabled: true,
                        minimumRemainingPercent: 33,
                    },
                },
                {
                    provider: 'copilot',
                    enabled: true,
                    minimumRemainingPercent: 10,
                    weeklyGuard: {
                        enabled: true,
                        minimumRemainingPercent: 10,
                    },
                },
            ],
            fallbackProvider: 'copilot',
        },
    },
    codex: {
        enabled: false,
    },
    claude: {
        enabled: false,
    },
    opencode: {
        enabled: false,
    },
    defaultProvider: 'copilot',
    copilot: { transformTransport: 'direct' },
    features: {
        autoMemoryPromotion: false,
        focusedDiff: false,
        gitCommitLookup: false,
        gitCrossCloneCherryPick: true,
        diffFilePicker: true,
        diffContentSearch: false,
        diffEngineToggle: false,
        sessionContextAttachments: true,
        chatPad: false,
        commitChatLens: true,
        commitChatLensDormantMode: 'ghost',
        autoAgentProviderRouting: false,
        ralphMultiAgentGrill: false,
        nativeCliSessions: false,
        teamsBridgeObservability: false,
        teamsAiAnswerRelay: true,
        teamsMessageReaction: false,
        teamsIc3OwnCommands: false,
        teamsReactionDelegation: false,
        teamsOutboundCompliance: false,
        sentinelNextSteps: true,
        sentinelTargetAutocomplete: true,
        sentinelTodoDependencies: true,
        sentinelTodoCategories: true,
        sentinelTodoExternalReferences: true,
        sentinelTodoInlineNotes: true,
        sentinelTodoScrubber: true,
        sentinelTodoJobs: true,
        sentinelAdditionalInstructions: true,
        toolScripting: true,
        toolScriptingMcp: true,
        queryPullRequestTool: true,
        sentinelPrOutcomeWake: true,
        sentinelFollowUpResults: true,
        sentinelRemoteResults: true,
        sentinelTodoDateTimeTriggers: true,
        sentinelDesktopMirror: false,
        botManagedConversations: false,
        quickAskSidenotes: true,
        arxivPaperIngest: false,
        scopeSwitcher: true,
        pinnedScopes: true,
        repoGroupExclusiveWriter: false,
        repoGroupAggregatedChats: false,
        schedulesInScheduledSlide: true,
        chatFolders: false,
        railManualRefresh: true,
        adminMachineSwitch: true,
        railStatusActions: true,
        schedulerDelayHint: true,
        composerWordHint: true,
        gitWorktreeExecution: false,
        sensitiveInput: false,
        explorerEditorTabs: true,
        explorerDelete: true,
        mcpServer: false,
        markdownPanelPreview: true,
        panelSourceSplit: true,
        panelTabReordering: true,
        panelTabGroups: true,
        binaryFileReveal: true,
        fileHistory: false,
        fileBlame: false,
        browserTabShortcuts: true,
        chatScopedBrowserTabs: false,
        browserFavorites: false,
        browserSearchEngine: 'off',
        htmlPageTab: true,
        chatStyleSelector: true,
        chatProviderSwitching: false,
        chatHistoryPaging: true,
        sentinelResultCards: true,
        defaultChatStyle: 'default',
        chatStylePrompts: {},
    },
    memoryPromotion: {
        batchSize: 50,
        timeoutMs: 90_000,
        model: undefined,
        aiNormalization: {
            enabled: false,
            timeoutMs: 60_000,
            model: undefined,
        },
    },
    store: {
        backend: 'sqlite',
    },
    monitoring: {
        heapCheck: {
            enabled: true,
            intervalMs: 30000,
            warnThreshold: 70,
            criticalThreshold: 85,
        },
    },
    skills: {
        autoUpdate: true,
        defaultSkills: [...DEFAULT_BUNDLED_SKILLS],
        globalExtraFolders: [],
        autoDetectDefaultFolders: true,
    },
    workItems: {
        hierarchy: {
            enabled: true,
        },
        sync: {
            enabled: false,
        },
        aiAuthoring: {
            enabled: false,
        },
        workflow: {
            enabled: false,
        },
    },
    effortLevels: {
        enabled: true,
    },
};

/**
 * Source indicator for each config field.
 * 'runtime' marks a value overlaid from live infrastructure (e.g. the actual
 * bound listening address) rather than the config file or a static default.
 */
export type ConfigFieldSource = 'default' | 'file' | 'runtime';

/**
 * Top-level (non-namespaced) scalar keys, generated from the admin registry
 * (editable scalars) plus the file-only scalar leaves. These are both the
 * source-tracked keys and the keys resolved by the generic top-level merge.
 */
const TOP_LEVEL_CONFIG_SOURCE_KEYS: readonly string[] = [
    ...TOP_LEVEL_ADMIN_SETTING_KEYS,
    ...FILE_ONLY_TOP_LEVEL_LEAVES.map(leaf => leaf.key),
];

/**
 * All tracked config field keys (flat, with dot notation for nested fields)
 */
export const CONFIG_SOURCE_KEYS = [
    ...TOP_LEVEL_CONFIG_SOURCE_KEYS,
    ...CONFIG_NAMESPACE_SOURCE_KEYS,
] as const;

export type ConfigSourceKey = typeof CONFIG_SOURCE_KEYS[number];

/**
 * Resolved config with per-field source indicators
 */
export interface AdminConfigWithSource {
    /** Fully resolved config with defaults applied */
    resolved: ResolvedCLIConfig;
    /** Per-field source indicator: 'default' or 'file' */
    sources: Record<ConfigSourceKey, ConfigFieldSource>;
    /** Canonical config file path */
    configFilePath: string;
}

// ============================================================================
// Default Values
// ============================================================================

/**
 * Extract the default value for a dot-notation config key from DEFAULT_CONFIG.
 * Returns the primitive value at the leaf, or undefined if the path doesn't exist.
 */
function getDefaultValueAtPath(key: string): unknown {
    const segments = key.split('.');
    let current: unknown = DEFAULT_CONFIG;
    for (const seg of segments) {
        if (typeof current !== 'object' || current === null) return undefined;
        current = (current as Record<string, unknown>)[seg];
    }
    return current;
}

/**
 * Build a flat map of default values for all tracked config source keys.
 * Keyed by the same dot-notation used in `sources`.
 */
export function getDefaultValues(): Record<ConfigSourceKey, unknown> {
    const defaults = {} as Record<ConfigSourceKey, unknown>;
    for (const key of CONFIG_SOURCE_KEYS) {
        defaults[key] = getDefaultValueAtPath(key);
    }
    return defaults;
}

// ============================================================================
// Config Resolution
// ============================================================================

/**
 * Get the path to the config file (~/.coc/config.yaml)
 */
export function getConfigFilePath(): string {
    return path.join(os.homedir(), COC_DIR, CONFIG_FILE_NAME);
}

/**
 * Load CLI configuration from the config file (~/.coc/config.yaml).
 * Returns undefined if the file doesn't exist or can't be parsed.
 * When no explicit configPath is provided, loads from ~/.coc/config.yaml.
 */
export function loadConfigFile(configPath?: string): CLIConfig | undefined {
    return loadConfigFromPath(configPath ?? getConfigFilePath());
}

/**
 * Load and parse a config file from a specific path.
 * Returns undefined if the file does not exist.
 * @throws {Error} if the file exists but contains invalid config
 */
function loadConfigFromPath(filePath: string): CLIConfig | undefined {
    if (!fs.existsSync(filePath)) {
        return undefined;
    }
    try {
        const content = fs.readFileSync(filePath, 'utf-8');
        const config = yaml.load(content);
        return validateConfig(config);
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('Invalid config file:')) {
            throw new Error(`Failed to load ${filePath}: ${error.message}`);
        }
        throw new Error(`Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * Validate and sanitize a config object using Zod schema.
 * @throws {Error} if config is invalid with detailed error message
 */
function validateConfig(config: unknown): CLIConfig | undefined {
    if (typeof config !== 'object' || config === null) {
        return undefined;
    }
    return validateConfigWithSchema(config) as CLIConfig;
}

/**
 * Write a CLIConfig to disk using atomic write (write-then-rename).
 * Creates parent directory if it does not exist.
 */
export function writeConfigFile(configPath: string, config: CLIConfig): void {
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = configPath + '.tmp';
    fs.writeFileSync(tmpPath, yaml.dump(config, { lineWidth: -1 }), 'utf-8');
    fs.renameSync(tmpPath, configPath);
}

/**
 * Resolve CLI configuration by merging config file with defaults.
 * Command-line options should be applied on top of the result.
 *
 * @param configPath - Optional path to the config file.
 * @param preloaded  - Optional pre-loaded config (skips file I/O when provided).
 */
export function resolveConfig(configPath?: string, preloaded?: CLIConfig): ResolvedCLIConfig {
    const fileConfig = preloaded ?? loadConfigFile(configPath);
    return mergeConfig(DEFAULT_CONFIG, fileConfig);
}

export function mergeConfig(base: ResolvedCLIConfig, override?: CLIConfig): ResolvedCLIConfig {
    if (!override) {
        return { ...base };
    }

    return {
        ...mergeTopLevelScalars(base, override),
        ...mergeConfigNamespaces(base, override, DEFAULT_BUNDLED_SKILLS),
    } as ResolvedCLIConfig;
}

/**
 * Resolve every top-level scalar key with the same `override ?? base` rule the
 * hand-written merge used, driven by the registry-generated key list. Every key
 * is written (undefined included) so optional scalars keep present-as-undefined
 * shape, matching the prior literal merge.
 */
function mergeTopLevelScalars(base: ResolvedCLIConfig, override: CLIConfig): Partial<ResolvedCLIConfig> {
    const result: Record<string, unknown> = {};
    const baseRecord = base as unknown as Record<string, unknown>;
    const overrideRecord = override as unknown as Record<string, unknown>;
    for (const key of TOP_LEVEL_CONFIG_SOURCE_KEYS) {
        result[key] = overrideRecord[key] ?? baseRecord[key];
    }
    return result as Partial<ResolvedCLIConfig>;
}

/**
 * Get resolved config with per-field source indicators.
 * For each field, reports whether the value comes from the config file or defaults.
 */
export function getResolvedConfigWithSource(configPath?: string): AdminConfigWithSource {
    const fileConfig = loadConfigFile(configPath);
    const resolved = mergeConfig(DEFAULT_CONFIG, fileConfig);

    const sources = {} as Record<ConfigSourceKey, ConfigFieldSource>;
    for (const key of CONFIG_SOURCE_KEYS) {
        sources[key] = getFieldSource(key, fileConfig);
    }

    return {
        resolved,
        sources,
        configFilePath: getConfigFilePath(),
    };
}

/**
 * Determine whether a config field value comes from file or default
 */
function getFieldSource(key: ConfigSourceKey, fileConfig: CLIConfig | undefined): ConfigFieldSource {
    if (!fileConfig) {
        return 'default';
    }

    const namespaceSource = getNamespaceFieldSource(key, fileConfig);
    if (namespaceSource) {
        return namespaceSource;
    }

    return (fileConfig as Record<string, unknown>)[key] !== undefined ? 'file' : 'default';
}

// ============================================================================
// Logging Config Resolution
// ============================================================================

/**
 * Resolve logging configuration by merging CLI flags with config file values and defaults.
 *
 * Precedence: CLI flag > config file logging section > defaults
 *
 * @param cliFlags - CLI flag values (--log-level, --log-dir, --verbose)
 * @param loggingConfig - The `logging:` section from the loaded config file
 */
export function resolveLoggingConfig(
    cliFlags: { logLevel?: string; logDir?: string; verbose?: boolean },
    loggingConfig?: LoggingConfig
): ResolvedLoggingConfig {
    const fileLevel = loggingConfig?.level;
    const level = cliFlags.verbose ? 'debug' : (cliFlags.logLevel ?? fileLevel ?? 'info');
    const dir = cliFlags.logDir ?? loggingConfig?.dir;
    const pretty = loggingConfig?.pretty ?? 'auto';
    const stores = loggingConfig?.stores ?? {};
    return { level, dir, pretty, stores };
}

// ============================================================================
// Process Store Factory
// ============================================================================

/**
 * Create the native SQLite process store. A configured file backend is ignored.
 */
export function createProcessStore(
    dataDir: string,
    backend?: 'file' | 'sqlite',
): SqliteProcessStore {
    if (backend === 'file') {
        printWarning('store.backend: file is unsupported; using the SQLite process store.');
    }
    return new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
}
