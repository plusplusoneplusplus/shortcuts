import type { ChatStyle } from './common';

export type AdminOutputFormat = 'table' | 'json' | 'csv' | 'markdown';
export type AdminImportMode = 'replace' | 'merge';
export type AdminConcreteAgentProvider = 'copilot' | 'codex' | 'claude' | 'freehand';
export type AdminDefaultProvider = AdminConcreteAgentProvider;

export interface AdminAutoProviderRoutingRule {
  provider: AdminConcreteAgentProvider;
  enabled?: boolean;
  minimumRemainingPercent?: number;
  weeklyGuard?: {
    enabled?: boolean;
    minimumRemainingPercent?: number;
  };
}

export interface AdminAutoProviderRoutingConfig {
  rules?: AdminAutoProviderRoutingRule[];
  fallbackProvider?: AdminConcreteAgentProvider;
}

export interface AdminResolvedConfig {
  model?: string;
  parallel?: number;
  timeout?: number | null;
  output?: AdminOutputFormat;
  toolCompactness?: 0 | 1 | 2 | 3;
  groupSingleLineMessages?: boolean;
  chat?: {
    followUpSuggestions?: {
      enabled?: boolean;
      count?: number;
    };
    askUser?: {
      enabled?: boolean;
    };
    /** Admin-configured global system prompt injected into user-facing agent sessions. */
    globalSystemPrompt?: string;
  };
  serve?: {
    serverName?: string;
  };
  terminal?: { enabled?: boolean };
  notes?: { enabled?: boolean };
  myWork?: { enabled?: boolean };
  pullRequests?: { autoRepairProjectThreads?: boolean };
  dreams?: {
    enabled?: boolean;
    provider?: AdminDefaultProvider;
    model?: string;
    idleCheckIntervalMs?: number;
    minIdleMs?: number;
    confidenceThreshold?: number;
    maxCandidates?: number;
    conversationLimit?: number;
    timeoutMs?: number;
  };
  dangerousCommandGuard?: { enabled?: boolean };
  codex?: { enabled?: boolean };
  claude?: { enabled?: boolean };
  freehand?: { enabled?: boolean };
  defaultProvider?: AdminDefaultProvider;
  agentProviderRouting?: {
    auto?: AdminAutoProviderRoutingConfig;
  };
  mcpOauth?: {
    enabled?: boolean;
    autoRefresh?: {
      enabled?: boolean;
    };
  };
  features?: {
    gitCommitLookup?: boolean;
    diffFilePicker?: boolean;
    chatPad?: boolean;
    autoAgentProviderRouting?: boolean;
    teamsBridgeObservability?: boolean;
    teamsAiAnswerRelay?: boolean;
    teamsMessageReaction?: boolean;
    botManagedConversations?: boolean;
    quickAskSidenotes?: boolean;
    gitWorktreeExecution?: boolean;
    repoGroupExclusiveWriter?: boolean;
    repoGroupAggregatedChats?: boolean;
  };
  effortLevels?: { enabled?: boolean };
  [key: string]: unknown;
}

export type AdminConfigFieldRuntime = 'live' | 'reloadable' | 'restartRequired';

export interface AdminConfigFieldMeta {
  runtime: AdminConfigFieldRuntime;
}

export interface AdminConfigChangeEffect {
  field: string;
  runtime: AdminConfigFieldRuntime;
  requiresRestart: boolean;
}

export interface AdminConfigResponse {
  config?: Record<string, unknown>;
  resolved?: AdminResolvedConfig;
  sources?: Record<string, string>;
  /** Default values for all tracked config keys (dot-notation, same keys as `sources`). */
  defaults?: Record<string, unknown>;
  revision?: number;
  fieldMetadata?: Record<string, AdminConfigFieldMeta>;
  effects?: AdminConfigChangeEffect[];
  /** The server's data directory as it runs (honours `--data-dir`). */
  dataDir?: string;
  [key: string]: unknown;
}

export interface AdminConfigUpdate {
  model?: string;
  parallel?: number;
  timeout?: number | null;
  output?: AdminOutputFormat | string;
  toolCompactness?: 0 | 1 | 2 | 3;
  groupSingleLineMessages?: boolean;
  'chat.followUpSuggestions.enabled'?: boolean;
  'chat.followUpSuggestions.count'?: number;
  'chat.askUser.enabled'?: boolean;
  /** null clears the stored value; '' also clears it. */
  'chat.globalSystemPrompt'?: string | null;
  'serve.serverName'?: string | null;
  'terminal.enabled'?: boolean;
  'myWork.enabled'?: boolean;
  'pullRequests.autoRepairProjectThreads'?: boolean;
  'dreams.enabled'?: boolean;
  'dreams.provider'?: AdminDefaultProvider | null;
  'dreams.model'?: string | null;
  'dreams.idleCheckIntervalMs'?: number;
  'dreams.timeoutMs'?: number;
  'dangerousCommandGuard.enabled'?: boolean;
  'mcpOauth.enabled'?: boolean;
  'mcpOauth.autoRefresh.enabled'?: boolean;
  'codex.enabled'?: boolean;
  'claude.enabled'?: boolean;
  'freehand.enabled'?: boolean;
  defaultProvider?: AdminDefaultProvider;
  'agentProviderRouting.auto'?: AdminAutoProviderRoutingConfig;
  'features.chatPad'?: boolean;
  'features.autoAgentProviderRouting'?: boolean;
  'features.teamsBridgeObservability'?: boolean;
  'features.teamsAiAnswerRelay'?: boolean;
  'features.teamsMessageReaction'?: boolean;
  'features.gitWorktreeExecution'?: boolean;
  'effortLevels.enabled'?: boolean;
  [key: string]: unknown;
}

/**
 * Response from GET /api/config/runtime.
 * Contains current feature flags and revision for the SPA to consume
 * without relying on stale HTML-embedded config.
 */
export interface RuntimeDashboardConfig {
  revision: number;
  features: {
    terminalEnabled: boolean;
    myWorkEnabled: boolean;
    ralphEnabled: boolean;
    vimNavigationEnabled: boolean;
    cronEnabled: boolean;
    dreamsEnabled: boolean;
    kustoEnabled: boolean;
    browserControlEnabled?: boolean;
    browserCursorOverlayEnabled?: boolean;
    browserNavigationApprovalEnabled?: boolean;
    browserHumanTakeoverEnabled?: boolean;
    serverBrowserEnabled?: boolean;
    browserShareSignInEnabled?: boolean;
    browserAppPreviewEnabled?: boolean;
    mcpOauthEnabled: boolean;
    codexEnabled: boolean;
    claudeEnabled: boolean;
    freehandEnabled: boolean;
    defaultProvider: AdminDefaultProvider;
    autoAgentProviderRoutingEnabled: boolean;
    gitCommitLookupEnabled: boolean;
    /** Chat Pad sticky note (`features.chatPad`), default off. */
    chatPadEnabled: boolean;
    /** Big tasks as linked pull requests (`features.linkedPullRequests`), default off. */
    linkedPullRequestsEnabled?: boolean;
    /** Moving threads to another computer (`features.moveThreads`), default off. */
    moveThreadsEnabled?: boolean;
    /** AI reviews on pull requests (`features.reviewTesting`), default off. */
    reviewTestingEnabled?: boolean;
    effortLevelsEnabled: boolean;
    /** Ask-mode dangerous shell command approval gate (feature flag, default off). */
    dangerousCommandGuardEnabled: boolean;
    teamsBridgeObservabilityEnabled: boolean;
    teamsAiAnswerRelayEnabled: boolean;
    teamsMessageReactionEnabled: boolean;
    botManagedConversationsEnabled: boolean;
    singleRowShellEnabled: boolean;
    repoGroupExclusiveWriterEnabled: boolean;
    /** Whether a repo group's Workspace chat list aggregates member chats (feature flag, default off). */
    repoGroupAggregatedChatsEnabled: boolean;
    splitWorkspacePanelEnabled: boolean;
    /** Whether the Projects shell (new look) replaces the classic dashboard shell (feature flag, default on). */
    projectsShellEnabled: boolean;
    /** Whether chat composers show the local voice dictation mic button (feature flag, default off). */
    voiceDictationEnabled: boolean;
    /** Whether dictation plays start/stop/error tones (`voice.sounds`, default on). */
    voiceSoundsEnabled: boolean;
    /**
     * Whether this CoC server supports isolated Git worktree execution for Work
     * Item / Ralph launches. Doubles as the remote-target capability signal.
     */
    gitWorktreeExecutionEnabled: boolean;
    /** Whether this owning server enables turn-count paging for chat history. */
    chatHistoryPagingEnabled: boolean;
    /** Presentation-only collapsed delegated job result cards. */
    /** Search engine for non-URL text typed in the browser address bar (`features.browserSearchEngine`); defaults off. */
    browserSearchEngine: 'off' | 'google' | 'bing' | 'duckduckgo';
    /**
     * Style new conversations start on, server-wide (`features.defaultChatStyle`).
     * `'default'` means "add no style instruction".
     */
    defaultChatStyle: ChatStyle;
  };
  hostname?: string;
  bindAddress?: string;
}

export interface AdminImportResponse {
  droppedCanvasRecords?: number;
  importedProcesses: number;
  importedWorkspaces: number;
  importedQueueFiles: number;
  importedBlobFiles: number;
  importedScheduleFiles: number;
  importedRepoPreferenceFiles: number;
  errors: string[];
  [key: string]: unknown;
}

// ── Agent Providers types ──────────────────────────────────────────

/** Wire-format identifier for an AI agent provider. */
export type AgentProviderId = 'copilot' | 'codex' | 'claude' | 'freehand';

/** SDK package install status for optional providers (Codex, Claude). */
export type ProviderInstallStatus = 'not-installed' | 'installing' | 'installed' | 'install-failed';

/** Status of a single agent provider as returned by GET /api/agent-providers. */
export interface AgentProviderStatus {
  /** Provider identifier. */
  id: AgentProviderId;
  /** Human-readable name shown in the UI. */
  label: string;
  /** Whether the provider is enabled by admin config. Copilot is always true. */
  enabled: boolean;
  /** Whether the provider is actually usable right now (enabled + SDK available). */
  available: boolean;
  /** When true the provider cannot be disabled by the admin. Copilot only. */
  locked?: boolean;
  /** Human-readable reason when enabled but not available. */
  reason?: string;
  /**
   * SDK package install status for optional providers (codex, claude).
   * Absent for Copilot (always bundled). Populated by the server using
   * in-memory install state or runtime require.resolve detection.
   */
  installStatus?: ProviderInstallStatus;
  /** The version of the provider's tool that runs (codex, claude); absent when it is not installed. */
  toolVersion?: string;
}

/** Response from GET /api/agent-providers. */
export interface AgentProvidersResponse {
  providers: AgentProviderStatus[];
}

// ── Agent Providers Quota types ──────────────────────────────────────────

/** A single quota-type snapshot for an agent provider. */
export interface ProviderQuotaType {
  /** Quota category name, e.g. "chat", "completions". */
  type: string;
  isUnlimitedEntitlement: boolean;
  usedRequests: number;
  entitlementRequests: number;
  /** 0.0–1.0, percentage of quota remaining. */
  remainingPercentage: number;
  usageAllowedWithExhaustedQuota: boolean;
  overage: number;
  /** ISO 8601 reset date, if known. */
  resetDate?: string;
}

/** Quota information for one provider (server quota cache; ExtensionService.ListExtensions `provider_quota`). */
export interface ProviderQuotaResult {
  id: AgentProviderId;
  quotaTypes: ProviderQuotaType[];
  /** Set when the provider quota could not be fetched. */
  error?: string;
}

/** The server quota cache's answer (ExtensionService.ListExtensions `provider_quota` on the wire). */
export interface AgentProvidersQuotaResponse {
  providers: ProviderQuotaResult[];
  /** ISO 8601 timestamp for the cache refresh that produced this response, or null before any refresh. */
  lastUpdated: string | null;
}
