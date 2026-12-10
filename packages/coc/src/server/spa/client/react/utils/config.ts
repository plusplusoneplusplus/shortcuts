/**
 * Dashboard config — reads server-provided configuration.
 *
 * Bootstrap config comes from window.__DASHBOARD_CONFIG__ (set by the HTML
 * template).  Feature flags are refreshed at page load from the
 * GET /api/config/runtime endpoint so that admin config changes take effect
 * on refresh without a server restart.
 */
import { DEFAULT_CHAT_STYLE, isChatStyle, type ChatStyle } from '@plusplusoneplusplus/coc-client';

interface DashboardConfig {
    apiBasePath: string;
    wsPath: string;
    hostname?: string;
    /**
     * Raw feature-flag map as embedded by the server / returned by
     * GET /api/config/runtime. Flags are flattened onto this object on read,
     * so new registry-driven flags need no per-flag plumbing here — read them
     * with isFeatureEnabled()/getFeatureValue() or add a typed accessor below.
     */
    features?: Record<string, unknown>;
    terminalEnabled?: boolean;
    myWorkEnabled?: boolean;
    myWorkTodayViewEnabled?: boolean;
    myLifeEnabled?: boolean;
    scratchpadEnabled?: boolean;
    scratchpadLayout?: 'horizontal' | 'vertical';
    workflowsEnabled?: boolean;
    pullRequestsEnabled?: boolean;
    pullRequestsSuggestionsEnabled?: boolean;
    pullRequestsAutoClassifyTeamEnabled?: boolean;
    serversEnabled?: boolean;
    ralphEnabled?: boolean;
    forEachEnabled?: boolean;
    mapReduceEnabled?: boolean;
    sentinelEnabled?: boolean;
    dangerousCommandGuardEnabled?: boolean;
    vimNavigationEnabled?: boolean;
    containerMode?: boolean;
    cronEnabled?: boolean;
    dreamsEnabled?: boolean;
    excalidrawEnabled?: boolean;
    canvasEnabled?: boolean;
    kustoEnabled?: boolean;
    browserControlEnabled?: boolean;
    browserFrameControlEnabled?: boolean;
    browserRichPasteEnabled?: boolean;
    browserHumanTakeoverEnabled?: boolean;
    browserCursorOverlayEnabled?: boolean;
    browserDemoRecordingEnabled?: boolean;
    browserAnnotationEnabled?: boolean;
    browserBackgroundControlEnabled?: boolean;
    browserNavigationApprovalEnabled?: boolean;
    mcpOauthEnabled?: boolean;
    focusedDiffEnabled?: boolean;
    sessionContextAttachmentsEnabled?: boolean;
    commitChatLensEnabled?: boolean;
    commitChatLensDormantMode?: 'ghost' | 'pill' | 'ghost-then-pill';
    ralphMultiAgentGrillEnabled?: boolean;
    containerDefaultAgentEnabled?: boolean;
    bindAddress?: string;
    /** Whether the Codex SDK provider is enabled (feature flag). */
    codexEnabled?: boolean;
    /** Whether the OpenCode SDK provider is enabled (feature flag). */
    opencodeEnabled?: boolean;
    /** Whether the Freehand ACP provider is enabled (feature flag). */
    freehandEnabled?: boolean;
    /** Concrete default AI provider when Auto routing is disabled. */
    defaultProvider?: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
    /** Whether Auto agent provider routing is enabled. */
    autoAgentProviderRoutingEnabled?: boolean;
    /** Whether the Work Items hierarchy board is enabled (feature flag). */
    workItemsHierarchyEnabled?: boolean;
    /** Whether remote Work Items provider integration is enabled (requires hierarchy). */
    workItemsSyncEnabled?: boolean;
    /** Whether the AI-assisted work item authoring composer is enabled (feature flag). */
    workItemsAiAuthoringEnabled?: boolean;
    /** Whether the durable Work Items/Goals workflow command center is enabled (feature flag). */
    workItemsWorkflowEnabled?: boolean;
    /** Whether direct commit SHA lookup in the Git tab is enabled (feature flag). */
    gitCommitLookupEnabled?: boolean;
    /** Whether cross-clone cherry-pick transfer in the Git tab is enabled (feature flag). */
    gitCrossCloneCherryPickEnabled?: boolean;
    /** Whether diff headers offer searchable changed-file navigation (feature flag, default on). */
    diffFilePickerEnabled?: boolean;
    /** Full-content search within multi-file reviews (feature flag, default off). */
    diffContentSearchEnabled?: boolean;
    /** Classic/Editor switch in file diff toolbars (feature flag, default off). */
    diffEngineToggleEnabled?: boolean;
    /** Chat Pad sticky note in chats (feature flag `features.chatPad`, default off). */
    chatPadEnabled?: boolean;
    /**
     * Whether opt-in Git worktree execution is enabled (feature flag). Doubles
     * as the target-server capability signal exposed via GET /api/config/runtime.
     */
    gitWorktreeExecutionEnabled?: boolean;
    /**
     * Whether the chat Style selector is enabled (feature flag). Doubles as the
     * target-server capability signal exposed via GET /api/config/runtime.
     */
    chatStyleSelectorEnabled?: boolean;
    /** Whether idle follow-ups may select a different concrete provider. */
    chatProviderSwitchingEnabled?: boolean;
    /**
     * Style new conversations start on, server-wide. Absent on a server that
     * predates the setting, which reads as `'default'` (no style instruction).
     */
    defaultChatStyle?: ChatStyle;
    /** Whether the Effort Tiers selector (Very Low/Low/Medium/High) is enabled in the composer. Enabled by default. */
    effortLevelsEnabled?: boolean;
    /** Whether the read-only native CLI sessions tab is enabled (feature flag). */
    nativeCliSessionsEnabled?: boolean;
    /** Whether the deprecated Plans (Dep.) / Tasks (Dep.) sub-tab is shown. Default false (hidden). */
    showPlanDepTab?: boolean;
    /** Whether the remote-first dashboard shell is enabled (feature flag). */
    /** Whether Quick Ask side-notes on assistant chat turns are enabled (admin: Quick Ask side-notes). */
    quickAskSidenotesEnabled?: boolean;
    /** Whether a lone pasted arXiv link is downloaded and embedded in Notes. */
    arxivPaperIngestEnabled?: boolean;
    /** Whether the sliding scope switcher (My Work · My Life · active workspace) is enabled (feature flag). */
    scopeSwitcherEnabled?: boolean;
    /** Whether pinned repos / repo groups get their own segments in the scope slide switcher. Default false. */
    pinnedScopesEnabled?: boolean;
    /** Whether schedule management lives in the chat-list "Scheduled" slide (definitions list + right-pane create/edit) instead of the Schedules tab. */
    schedulesInScheduledSlideEnabled?: boolean;
    /** Whether user-created chat folders are shown in the chat list. Default false. */
    chatFoldersEnabled?: boolean;
    /** Whether a repo group's Workspace chat list aggregates member chats. Default false. */
    repoGroupAggregatedChatsEnabled?: boolean;
    /** Whether the collapsed workspace rail offers manual sidebar refresh. Default false. */
    railManualRefreshEnabled?: boolean;
    adminMachineSwitchEnabled?: boolean;
    /** Whether the collapsed workspace rail mirrors the Admin and quota controls. Default false. */
    railStatusActionsEnabled?: boolean;
    schedulerDelayHintEnabled?: boolean;
    /** Whether chat composers show the client-side English word hint. Default true. */
    composerWordHintEnabled?: boolean;
    /** Whether chat composers show the local voice dictation mic button. Default false. */
    voiceDictationEnabled?: boolean;
    /** Whether the File Explorer shows VS Code-style multiple editor tabs. Default true. */
    explorerEditorTabsEnabled?: boolean;
    /** Whether unified right-panel Markdown file tabs offer a rendered preview. Default true. */
    markdownPanelPreviewEnabled?: boolean;
    /** Whether unified right-panel source files can be split into two panes. Default true. */
    panelSourceSplitEnabled?: boolean;
    /** Whether unified right-panel resource tabs can be reordered. Default true. */
    panelTabReorderingEnabled?: boolean;
    /** Whether fixed inline right-panel tab groups are enabled. Default true. */
    panelTabGroupsEnabled?: boolean;
    /** Whether right-panel binary placeholders offer "Open in Explorer". Default false. */
    binaryFileRevealEnabled?: boolean;
    fileHistoryEnabled?: boolean;
    fileBlameEnabled?: boolean;
    /** Whether right-panel web tabs show `coc://` To-do, Settings and Terminal pages. Default false. */
    /** Whether Ctrl/Cmd+1–9 switch right-panel browser tabs and held-modifier hints show. Default false. */
    browserTabShortcutsEnabled?: boolean;
    /** Whether right-panel web pages belong to the conversation that opened them. Default false. */
    chatScopedBrowserTabsEnabled?: boolean;
    /** Whether the desktop browser toolbar shows the favorites star menu. Default false. */
    browserFavoritesEnabled?: boolean;
    /** Search engine for non-URL text typed in the browser address bar. Default off. */
    browserSearchEngine?: 'off' | 'google' | 'bing' | 'duckduckgo';
    /** Whether the owning server allows confirmed permanent Explorer deletion. Default true. */
    explorerDeleteEnabled?: boolean;
    /** Desktop: whether local .html/.htm chat links open as a rendered page tab. Default true. */
    htmlPageTabEnabled?: boolean;
    /** Typing-driven client prewarm debounce (ms), resolved from env on the server. */
    prewarmDebounceMs?: number;
    /** Warm-client idle TTL (ms), resolved from env on the server. `0` means warming is disabled. */
    warmClientTtlMs?: number;
}

/** Cached runtime config loaded from the API. */
let _runtimeConfig: DashboardConfig | null = null;
let _runtimeConfigPromise: Promise<void> | null = null;

export const DASHBOARD_CONFIG_UPDATED_EVENT = 'coc-dashboard-config-updated';

function getBootstrapConfig(): DashboardConfig {
    const config = (window as any).__DASHBOARD_CONFIG__;
    if (!config) {
        return { apiBasePath: '/api', wsPath: '/ws' };
    }
    // Flatten the embedded feature map so flags are readable as top-level
    // config fields (legacy flat embeds keep working unchanged).
    if (config.features && typeof config.features === 'object') {
        return { ...config, ...config.features };
    }
    return config;
}

function getConfig(): DashboardConfig {
    if (_runtimeConfig) return _runtimeConfig;
    return getBootstrapConfig();
}

export function applyRuntimeConfigPatch(patch: Record<string, unknown>): void {
    const current = getConfig();
    const nextFeatures = {
        ...(current.features ?? {}),
        ...patch,
    };
    _runtimeConfig = {
        ...current,
        ...patch,
        features: nextFeatures,
    };
    window.dispatchEvent(new CustomEvent(DASHBOARD_CONFIG_UPDATED_EVENT, {
        detail: { patch, config: _runtimeConfig },
    }));
}

/**
 * Generic read of a boolean runtime feature flag by its
 * RuntimeDashboardConfig.features name (e.g. 'serversEnabled').
 * Prefer this (or a typed accessor below) for new registry-driven flags.
 */
export function isFeatureEnabled(flag: string): boolean {
    return (getConfig() as unknown as Record<string, unknown>)[flag] === true;
}

/** Generic read of a non-boolean runtime feature value (e.g. 'scratchpadLayout'). */
export function getFeatureValue(flag: string): unknown {
    return (getConfig() as unknown as Record<string, unknown>)[flag];
}

/**
 * Fetch fresh feature flags from GET /api/config/runtime and merge them
 * into the active config.  Called once on page load from App initialization.
 * Non-fatal: if the endpoint fails, the SPA falls back to bootstrap config.
 */
export async function loadRuntimeConfig(): Promise<void> {
    if (_runtimeConfigPromise) return _runtimeConfigPromise;
    _runtimeConfigPromise = _doLoadRuntimeConfig();
    return _runtimeConfigPromise;
}

async function _doLoadRuntimeConfig(): Promise<void> {
    await _fetchAndApplyRuntimeConfig(getBootstrapConfig().apiBasePath);
}

/**
 * Fetch runtime config from a given API base and merge into active config.
 * Shared between initial page load and container-mode agent switches.
 */
async function _fetchAndApplyRuntimeConfig(apiBase: string): Promise<void> {
    try {
        const bootstrap = getBootstrapConfig();
        const resp = await fetch(`${apiBase}/config/runtime`);
        if (!resp.ok) return;
        const data = await resp.json();
        if (!data || typeof data !== 'object' || !data.features) return;

        // Merge runtime features into the active config, preserving
        // bootstrap-only fields. Flags are spread flat so every flag in
        // RuntimeDashboardConfig.features lands on the config without
        // per-flag plumbing.
        _runtimeConfig = {
            ...bootstrap,
            ...data.features,
            features: data.features,
            hostname: data.hostname ?? bootstrap.hostname,
            bindAddress: data.bindAddress ?? bootstrap.bindAddress,
        };
    } catch {
        // Non-fatal — fall back to bootstrap config
    }
}

/**
 * Reset the runtime config cache.  Exposed for testing only.
 * @internal
 */
export function _resetRuntimeConfig(): void {
    _runtimeConfig = null;
    _runtimeConfigPromise = null;
}

/**
 * Module-level current agent ID for container mode API routing.
 * Set by AppContext when the selected workspace changes.
 * When set, getApiBase() returns `/api/agent/:agentId` so all API calls
 * are routed through the container's agent proxy.
 */
let _currentAgentId: string | null = null;

/** Called by AppContext when selected workspace changes.
 * In container mode, re-fetches runtime config from the agent so feature
 * flags (ralph, loops, etc.) reflect the agent's actual config.
 */
export function setCurrentAgentId(agentId: string | null): void {
    const prev = _currentAgentId;
    _currentAgentId = agentId;
    if (agentId && agentId !== prev && isContainerMode()) {
        const base = getBootstrapConfig().apiBasePath + '/agent/' + encodeURIComponent(agentId);
        _runtimeConfigPromise = _fetchAndApplyRuntimeConfig(base);
    }
}

export function getCurrentAgentId(): string | null {
    return _currentAgentId;
}

export function getApiBase(): string {
    const base = getConfig().apiBasePath;
    if (isContainerMode() && _currentAgentId) {
        return base + '/agent/' + encodeURIComponent(_currentAgentId);
    }
    return base;
}

/** Returns the raw API base path without agent prefix. Use for container-level endpoints. */
export function getRawApiBase(): string {
    return getConfig().apiBasePath;
}

export function getWsPath(): string {
    return getConfig().wsPath;
}

export function getHostname(): string | undefined {
    return getConfig().hostname;
}

/** Reachable backend endpoints for the current origin. */
export interface BackendEndpointInfo {
    /** host:port the browser is connected to, e.g. "127.0.0.1:3000". */
    host: string;
    /** Full REST API base URL, e.g. "http://127.0.0.1:3000/api". */
    apiUrl: string;
    /** Full WebSocket URL, e.g. "ws://127.0.0.1:3000/ws". */
    wsUrl: string;
}

/**
 * Pure composer for {@link BackendEndpointInfo}. Kept DOM-free so it can be unit
 * tested without a browser. `protocol` is the page protocol (e.g. "https:") and
 * decides the ws/wss scheme.
 */
export function composeBackendEndpointInfo(
    origin: string,
    host: string,
    protocol: string,
    apiBasePath: string,
    wsPath: string,
): BackendEndpointInfo {
    const wsScheme = protocol === 'https:' ? 'wss:' : 'ws:';
    return {
        host,
        apiUrl: `${origin}${apiBasePath}`,
        wsUrl: `${wsScheme}//${host}${wsPath}`,
    };
}

/**
 * Resolve the backend endpoints the SPA is actually connected to. Host/port
 * come from `window.location` (the address the browser dialed), combined with
 * the raw API base and WS path from config. Returns undefined outside a browser
 * (e.g. SSR/test contexts without a location).
 */
export function getBackendEndpointInfo(): BackendEndpointInfo | undefined {
    const loc = (globalThis as typeof globalThis & { window?: Window }).window?.location;
    if (!loc || !loc.host) return undefined;
    return composeBackendEndpointInfo(loc.origin, loc.host, loc.protocol, getRawApiBase(), getWsPath());
}

export function isTerminalEnabled(): boolean {
    return getConfig().terminalEnabled !== false;
}

/** Desktop HTML page tabs (`features.htmlPageTab`); on unless the server says off. */
export function isHtmlPageTabEnabled(): boolean {
    return getConfig().htmlPageTabEnabled !== false;
}

/** Unified right-panel tab reordering (`features.panelTabReordering`); on unless the server says off. */
export function isPanelTabReorderingEnabled(): boolean {
    return getConfig().panelTabReorderingEnabled !== false;
}

/** Fixed inline right-panel tab groups (`features.panelTabGroups`); on unless the server says off. */
export function isPanelTabGroupsEnabled(): boolean {
    return getConfig().panelTabGroupsEnabled !== false;
}

/** "Open in Explorer" under right-panel binary placeholders (`features.binaryFileReveal`); on unless the server says off. */
export function isBinaryFileRevealEnabled(): boolean {
    return getConfig().binaryFileRevealEnabled !== false;
}

/** Read-only Git history for right-panel file tabs (`features.fileHistory`); off unless the server says on. */
export function isFileHistoryEnabled(): boolean {
    return getConfig().fileHistoryEnabled === true;
}

/** Git blame toggle for right-panel file tabs (`features.fileBlame`); off unless the server says on. */
export function isFileBlameEnabled(): boolean {
    return getConfig().fileBlameEnabled === true;
}

/** Ctrl/Cmd+number browser-tab switching and hints (`features.browserTabShortcuts`); on unless the server says off. */
export function isBrowserTabShortcutsEnabled(): boolean {
    return getConfig().browserTabShortcutsEnabled !== false;
}

/** Right-panel web pages owned by the conversation that opened them (`features.chatScopedBrowserTabs`); off unless the server says on. */
export function isChatScopedBrowserTabsEnabled(): boolean {
    return getConfig().chatScopedBrowserTabsEnabled === true;
}

/** Desktop browser favorites and most-visited star menu (`features.browserFavorites`); off unless the server says on. */
export function isBrowserFavoritesEnabled(): boolean {
    return getConfig().browserFavoritesEnabled === true;
}

export type BrowserSearchEngine = 'off' | 'google' | 'bing' | 'duckduckgo';

/** Engine for non-URL text typed in the browser address bar (`features.browserSearchEngine`); off unless the server names one. */
export function getBrowserSearchEngine(): BrowserSearchEngine {
    const engine = getConfig().browserSearchEngine;
    return engine === 'google' || engine === 'bing' || engine === 'duckduckgo' ? engine : 'off';
}

/** Rendered Markdown in unified right-panel file tabs (`features.markdownPanelPreview`); on unless the server says off. */
export function isMarkdownPanelPreviewEnabled(): boolean {
    return getConfig().markdownPanelPreviewEnabled !== false;
}

/** Side-by-side unified right-panel source files (`features.panelSourceSplit`); on unless the server says off. */
export function isPanelSourceSplitEnabled(): boolean {
    return getConfig().panelSourceSplitEnabled !== false;
}

/** Scheduler delay labels on the ALL/AP buttons (`features.schedulerDelayHint`); on unless the server says off. */
export function isSchedulerDelayHintEnabled(): boolean {
    return getConfig().schedulerDelayHintEnabled !== false;
}

/** Local Explorer deletion (`features.explorerDelete`); on unless the server says off. */
export function isExplorerDeleteEnabled(): boolean {
    return getConfig().explorerDeleteEnabled !== false;
}

export function isMyWorkEnabled(): boolean {
    return getConfig().myWorkEnabled === true;
}

/** Returns true when the My Work "Today view" tab is enabled (default off). */
export function isMyWorkTodayViewEnabled(): boolean {
    return getConfig().myWorkTodayViewEnabled === true;
}

export function isMyLifeEnabled(): boolean {
    return getConfig().myLifeEnabled === true;
}

export function isScratchpadEnabled(): boolean {
    return getConfig().scratchpadEnabled === true;
}

export function getScratchpadLayout(): 'horizontal' | 'vertical' {
    return getConfig().scratchpadLayout === 'horizontal' ? 'horizontal' : 'vertical';
}

/**
 * Typing-driven client prewarm debounce (ms), resolved from env on the server
 * (COC_WARM_PREWARM_DEBOUNCE_MS) and surfaced via runtime config. Falls back to
 * the 500ms default when the value is missing or invalid.
 */
export function getPrewarmDebounceMs(): number {
    const raw = (getConfig() as unknown as Record<string, unknown>).prewarmDebounceMs;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 500;
}

/**
 * Warm-client idle TTL (ms), resolved from env on the server
 * (COC_WARM_CLIENT_TTL_MS) and surfaced via runtime config. Falls back to the
 * 300000ms (5 minute) default when the value is missing or invalid. A surfaced
 * value of `0` means warming is disabled and is returned as-is.
 */
export function getWarmClientTtlMs(): number {
    const raw = (getConfig() as unknown as Record<string, unknown>).warmClientTtlMs;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 300000;
}

export function isWorkflowsEnabled(): boolean {
    return getConfig().workflowsEnabled === true;
}

export function isPullRequestsEnabled(): boolean {
    return getConfig().pullRequestsEnabled === true;
}

export function isPullRequestsSuggestionsEnabled(): boolean {
    return getConfig().pullRequestsSuggestionsEnabled === true;
}

export function isPullRequestsAutoClassifyTeamEnabled(): boolean {
    return getConfig().pullRequestsAutoClassifyTeamEnabled === true;
}

export function isServersEnabled(): boolean {
    return getConfig().serversEnabled === true;
}

export function isRalphEnabled(): boolean {
    return getConfig().ralphEnabled === true;
}

export function isRalphMultiAgentGrillEnabled(): boolean {
    return getConfig().ralphMultiAgentGrillEnabled === true;
}

export function isForEachEnabled(): boolean {
    return getConfig().forEachEnabled === true;
}

export function isMapReduceEnabled(): boolean {
    return getConfig().mapReduceEnabled === true;
}

export function isSentinelEnabled(): boolean {
    return getConfig().sentinelEnabled === true;
}

export function isVimNavigationEnabled(): boolean {
    return getConfig().vimNavigationEnabled === true;
}

export function isContainerMode(): boolean {
    return getConfig().containerMode === true;
}

export function isCronEnabled(): boolean {
    return getConfig().cronEnabled === true;
}

export function isDreamsEnabled(): boolean {
    return getConfig().dreamsEnabled === true;
}

export function isNativeCliSessionsEnabled(): boolean {
    return getConfig().nativeCliSessionsEnabled === true;
}

/** Returns true when the deprecated Plans (Dep.) / Tasks (Dep.) sub-tab should be shown. */
export function isShowPlanDepTab(): boolean {
    return getConfig().showPlanDepTab === true;
}

/** Live `features.quickAskSidenotes` flag (admin: Quick Ask side-notes). */
export function isQuickAskSidenotesEnabled(): boolean {
    return getConfig().quickAskSidenotesEnabled === true;
}

/** Live `features.arxivPaperIngest` flag for Notes paste interception. */
export function isArxivPaperIngestEnabled(): boolean {
    return getConfig().arxivPaperIngestEnabled === true;
}

/** Returns true when the sliding scope switcher (My Work · My Life · active workspace) is enabled. */
export function isScopeSwitcherEnabled(): boolean {
    return getConfig().scopeSwitcherEnabled === true;
}

/** Returns true when pinned repos / repo groups render as their own scope-switcher segments. */
export function isPinnedScopesEnabled(): boolean {
    return getConfig().pinnedScopesEnabled === true;
}

/** Returns true when schedule management in the chat-list "Scheduled" slide is enabled. */
export function isSchedulesInScheduledSlideEnabled(): boolean {
    return getConfig().schedulesInScheduledSlideEnabled === true;
}

export function isExcalidrawEnabled(): boolean {
    return getConfig().excalidrawEnabled === true;
}

/** Returns true when the chat canvas side panel is enabled. */
export function isCanvasEnabled(): boolean {
    return getConfig().canvasEnabled === true;
}

/** Returns true when the Kusto query canvas is enabled. */
export function isKustoEnabled(): boolean {
    return getConfig().kustoEnabled === true;
}

export function isBrowserControlEnabled(): boolean {
    return isFeatureEnabled('browserControlEnabled');
}

/** Returns true when the default-off desktop browser demo recorder is enabled. */
export function isBrowserDemoRecordingEnabled(): boolean {
    return getConfig().browserDemoRecordingEnabled === true;
}

/** Keep browser control for workspaces with active turns after the window switches away; on unless the server says off. */
export function isBrowserBackgroundControlEnabled(): boolean {
    return getConfig().browserBackgroundControlEnabled !== false;
}

export function isMcpOauthEnabled(): boolean {
    return getConfig().mcpOauthEnabled === true;
}

export function isFocusedDiffEnabled(): boolean {
    return getConfig().focusedDiffEnabled === true;
}

/** Returns true when drag/drop session-context attachments are enabled. */
export function isSessionContextAttachmentsEnabled(): boolean {
    return getConfig().sessionContextAttachmentsEnabled === true;
}

/** Returns true when commit chat lens placement is enabled. */
export function isCommitChatLensEnabled(): boolean {
    return getConfig().commitChatLensEnabled === true;
}

/**
 * Returns the dormant mode for the lens: 'ghost' (fade), 'pill' (collapse), or
 * 'ghost-then-pill' (fade, then auto-collapse to the pill after 15s). Falls back
 * to 'ghost' for any unknown/absent value.
 */
export function getCommitChatLensDormantMode(): 'ghost' | 'pill' | 'ghost-then-pill' {
    const mode = getConfig().commitChatLensDormantMode;
    return mode === 'pill' || mode === 'ghost-then-pill' ? mode : 'ghost';
}

export function isContainerDefaultAgentEnabled(): boolean {
    return getConfig().containerDefaultAgentEnabled === true;
}

/** Returns true when the Codex SDK provider feature flag is enabled. */
export function isCodexEnabled(): boolean {
    return getConfig().codexEnabled === true;
}

/** Returns true when Auto provider routing is enabled. */
export function isAutoAgentProviderRoutingEnabled(): boolean {
    return getConfig().autoAgentProviderRoutingEnabled === true;
}

/** Returns true when the Work Items hierarchy board feature flag is enabled. */
export function isWorkItemsHierarchyEnabled(): boolean {
    return getConfig().workItemsHierarchyEnabled === true;
}

/** Returns true when remote Work Items provider integration is enabled and hierarchy mode is enabled. */
export function isWorkItemsSyncEnabled(): boolean {
    const config = getConfig();
    return config.workItemsHierarchyEnabled === true && config.workItemsSyncEnabled === true;
}

/** Returns true when the AI-assisted work item authoring composer feature flag is enabled. */
export function isWorkItemsAiAuthoringEnabled(): boolean {
    return getConfig().workItemsAiAuthoringEnabled === true;
}

/** Returns true when the durable Work Items/Goals workflow feature flag is enabled. */
export function isWorkItemsWorkflowEnabled(): boolean {
    return getConfig().workItemsWorkflowEnabled === true;
}

/** Returns true when direct commit SHA lookup in the Git tab is enabled. */
export function isGitCommitLookupEnabled(): boolean {
    return getConfig().gitCommitLookupEnabled === true;
}

/** Returns true when cross-clone cherry-pick transfer in the Git tab is enabled. */
export function isGitCrossCloneCherryPickEnabled(): boolean {
    return getConfig().gitCrossCloneCherryPickEnabled === true;
}

/** Searchable changed-file navigation from diff headers (`features.diffFilePicker`); on unless the server says off. */
export function isDiffFilePickerEnabled(): boolean {
    return getConfig().diffFilePickerEnabled !== false;
}

/** Full-content review search is opt-in (`features.diffContentSearch`). */
export function isDiffContentSearchEnabled(): boolean {
    return getConfig().diffContentSearchEnabled === true;
}

/** The Chat Pad card is opt-in (`features.chatPad`). */
export function isChatPadEnabled(): boolean {
    return getConfig().chatPadEnabled === true;
}

/** The Classic/Editor diff engine switch is opt-in (`features.diffEngineToggle`). */
export function isDiffEngineToggleEnabled(): boolean {
    return getConfig().diffEngineToggleEnabled === true;
}

/**
 * Returns true when opt-in Git worktree execution is enabled on the active
 * server. Reads the same runtime flag the target server advertises as its
 * worktree capability signal.
 */
export function isGitWorktreeExecutionEnabled(): boolean {
    return getConfig().gitWorktreeExecutionEnabled === true;
}

/**
 * Returns true when user-created chat folders are enabled (`features.chatFolders`).
 *
 * Gates the folder UI only — the REST routes and the schema migration always
 * ship, so membership survives the flag being turned off and back on.
 */
export function isChatFoldersEnabled(): boolean {
    return getConfig().chatFoldersEnabled === true;
}

/** Returns true when the collapsed rail offers manual sidebar refresh. */
export function isRailManualRefreshEnabled(): boolean {
    return getConfig().railManualRefreshEnabled !== false;
}

/** Returns true when Desktop Admin may target a registered remote server (`features.adminMachineSwitch`); on unless the server says off. */
export function isAdminMachineSwitchEnabled(): boolean {
    return getConfig().adminMachineSwitchEnabled !== false;
}

/** Returns true when the collapsed workspace rail mirrors Admin and quota (`features.railStatusActions`). */
export function isRailStatusActionsEnabled(): boolean {
    return getConfig().railStatusActionsEnabled !== false;
}

/**
 * Returns true when a repo group's Workspace chat list aggregates group-owned
 * and member chats (`features.repoGroupAggregatedChats`). Gates UI only — the
 * read-only `/api/repo-groups/:id/chats` feed ships regardless.
 */
export function isRepoGroupAggregatedChatsEnabled(): boolean {
    return getConfig().repoGroupAggregatedChatsEnabled === true;
}

/**
 * Returns true when chat composers show the client-side English word hint
 * (`features.composerWordHint`). Default on; only an explicit `false` disables it.
 */
export function isComposerWordHintEnabled(): boolean {
    return getConfig().composerWordHintEnabled !== false;
}

/** Returns true when chat composers show the voice dictation mic button (`voice.enabled`, default off). */
export function isVoiceDictationEnabled(): boolean {
    return getConfig().voiceDictationEnabled === true;
}

/**
 * Returns true when the File Explorer's multi-tab editor is enabled
 * (`features.explorerEditorTabs`).
 *
 * With the flag off the Explorer keeps its current single replaceable preview
 * pane; with it on the editor area grows a VS Code-style tab strip whose tabs
 * are persisted per workspace. Gates UI only — nothing server-side changes.
 */
export function isExplorerEditorTabsEnabled(): boolean {
    return getConfig().explorerEditorTabsEnabled !== false;
}

/**
 * Returns true when the chat Style selector is enabled on the active server.
 * Reads the same runtime flag a target server advertises as its Style capability.
 */
export function isChatStyleSelectorEnabled(): boolean {
    return getConfig().chatStyleSelectorEnabled === true;
}

/** Whether the active server allows concrete provider selection on follow-ups. */
export function isChatProviderSwitchingEnabled(): boolean {
    return getConfig().chatProviderSwitchingEnabled === true;
}

/**
 * The style new conversations start on for the active server
 * (`features.defaultChatStyle`). `'default'` means "add no style instruction",
 * and is also what an older server that omits the flag reads as.
 *
 * Used to seed a composer, never to override a pick the user already made.
 */
export function getDefaultChatStyle(): ChatStyle {
    const configured = getConfig().defaultChatStyle;
    return isChatStyle(configured) ? configured : DEFAULT_CHAT_STYLE;
}

/** Returns true when the Effort Tiers selector is enabled (replaces model picker + effort pill). */
export function isEffortLevelsEnabled(): boolean {
    return getConfig().effortLevelsEnabled === true;
}

/** Returns the configured concrete default AI provider. */
export function getConfiguredDefaultProvider(): 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand' {
    return getConfig().defaultProvider ?? 'copilot';
}

/** Returns the concrete default AI provider for UI surfaces that require an SDK provider. */
export function getDefaultProvider(): 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand' {
    return getConfiguredDefaultProvider();
}

/** Returns the currently active provider (alias for getDefaultProvider). */
export function getActiveProvider(): 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand' {
    return getDefaultProvider();
}

/** Returns the raw bind address the server is listening on (e.g., '0.0.0.0'), if known. */
export function getBindAddress(): string | undefined {
    return getConfig().bindAddress;
}

/**
 * Returns true when the server is bound to an address that exposes it on all
 * network interfaces. Currently matches IPv4 wildcard '0.0.0.0' and the IPv6
 * wildcard '::' (and the equivalent '[::]' display form).
 */
export function isExposedBinding(): boolean {
    const addr = getConfig().bindAddress;
    if (!addr) return false;
    return addr === '0.0.0.0' || addr === '::' || addr === '[::]';
}
