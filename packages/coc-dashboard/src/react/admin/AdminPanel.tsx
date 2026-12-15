/**
 * AdminPanel — full admin page replacing vanilla admin.ts.
 * Config sections, operational tools, storage actions, and diagnostics.
 *
 * Visuals are driven by `admin-redesign.css` (a Linear-inspired CSS layer
 * scoped under `.admin-redesign`).
 */

import { readEffortTierSettingsTarget } from './openConfiguration';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { useApp } from '../contexts/AppContext';
import { SHOW_WELCOME_TUTORIAL } from '../featureFlags';
import { isDesktopShell } from '../hooks/ui/useDesktopShell';
import { useLinkHandlers } from '../hooks/useLinkHandlers';
import { useOnboardingPreferences } from '../hooks/useOnboardingPreferences';
import type { AdminSubTab, DashboardTab } from '../types/dashboard';
import { Spinner, ToastContainer, useToast } from '../ui';
import { getLinkHandlersMeta } from '../utils/link-handler';
import { patchGlobalPreferences } from '../utils/preferencesApi';
import { FeatureTip } from '../welcome/FeatureTip';
import './admin-redesign.css';
import { PromptsPanel } from './PromptsPanel';
import { ProviderTokensSection } from './ProviderTokensSection';
import { AccountsSection } from './accounts/AccountsSection';
import { SettingsCard } from './SettingsCard';
import { BrowserSectionNav, DesktopBrowserPreferences } from './DesktopBrowserPreferences';
import { DesktopExecutablePaths } from './DesktopExecutablePaths';
import { BrowserApprovedSites } from './BrowserApprovedSites';
import { AdminRow, AdminToggle, SourceBadge } from './adminControls';
import { AdminSearchSection, AdminSettingsSearchProvider, parseSettingsQuery } from './adminSettingsSearch';

import { isContainerMode } from '../utils/config';
import { AdminMachineSelector, useAdminDirtyGuard, useAdminLocalBadge, useAdminServer } from './adminTarget';
import { AIProviderPage } from './AIProviderPage';
import {
    ALL_TOOL_NAV_ITEMS,
    DEFAULT_SETTINGS_SUBTAB,
    SETTINGS_SUBTABS,
    TOOL_NAV_LOOKUP,
    TOOL_TAB_GROUP_LABELS,
    buildAdminNavGroups,
    deriveActiveNav,
    getAdminTabLabel,
    getSettingsSubTabMeta,
    parseSettingsSubTabFromHash,
    type AdminNavItem,
    type SettingsSubTab,
} from './adminNavigation';
import { useAdminFeatureSettings } from './useAdminFeatureSettings';
import { useAdminChatStyleSettings } from './useAdminChatStyleSettings';
import { TabFeatureSettingsCard, dataDirPath } from './FeatureSettingsCard';
import { AdminSubtabRow } from './AdminSubtabRow';
import { TeamsIc3StatusCard } from './TeamsIc3StatusCard';
import { SandboxDiskCard } from './SandboxDiskCard';
import { PhonePairingCard } from './PhonePairingCard';
import { SandboxListCard } from './SandboxListCard';
import { EnvironmentsCard } from './EnvironmentsCard';
import type { FeatureSettingTab } from '@plusplusoneplusplus/coc-shared/coc';

const GUARDED_FEATURE_TABS: { tab: FeatureSettingTab; label: string }[] = [
    { tab: 'ai', label: 'AI & Execution features' },
    { tab: 'chat', label: 'Chat features' },
    { tab: 'appearance', label: 'Interface features' },
    { tab: 'features', label: 'Workspace features' },
    { tab: 'integrations', label: 'Integration features' },
    { tab: 'teamsMessages', label: 'Messages setting' },
    { tab: 'teams', label: 'Teams features' },
    { tab: 'browser', label: 'Browser features' },
    { tab: 'sandboxes', label: 'Sandbox settings' },
    { tab: 'voice', label: 'Voice settings' },
];
import { ChatStyleSettingsCard } from './ChatStyleSettingsCard';
import { useAdminConfigForm } from './useAdminConfigForm';
import { useAdminPreferencesForm } from './useAdminPreferencesForm';
import { AiExecutionCard, AppearanceCard, AppearanceSectionNav, ChatExperienceCard } from './configSettingsCards';
import { useAdminProviderSettings } from './useAdminProviderSettings';
import { useDreamsAdminConfig } from './useDreamsAdminConfig';
import { useServerRuntime } from './useServerRuntime';
import { useAdminSaveShortcut, type AdminSaveShortcutTarget } from './useAdminSaveShortcut';
import { DataOperationsPanel } from './DataOperationsPanel';
import { PluginsPanel } from './plugins/PluginsPanel';
import { VoiceModelsCard } from './VoiceModelsCard';
import { ServerRuntimePanel } from './ServerRuntimePanel';
import { adminApi, getServerInfo } from '../api/server';
import { getServerConfig, getUserPreferences } from '../api/settings';

// Re-exported so existing consumers (e.g. AdminPanel.nav.test) keep importing
// the navigation constants from the admin shell. Pure policy now lives in
// `./adminNavigation`.
export { ALL_TOOL_NAV_ITEMS, TOOL_TAB_GROUP_LABELS };

const AgentManagementPanel = lazy(() => import('../repos/AgentManagementPanel').then(m => ({ default: m.AgentManagementPanel })));
const IMSettingsSection = lazy(() => import('./IMSettingsSection').then(m => ({ default: m.IMSettingsSection })));
const TeamsConnectionCard = lazy(() => import('./TeamsConnectionCard').then(m => ({ default: m.TeamsConnectionCard })));
const WhatsAppConnectionCard = lazy(() => import('./WhatsAppConnectionCard').then(m => ({ default: m.WhatsAppConnectionCard })));

// Tool views embedded in the admin right panel. Keeping the imports here
// (not in Router.tsx) means the admin shell owns their layout.
const SkillsView = lazy(() => import('../features/skills/SkillsView').then(m => ({ default: m.SkillsView })));
const LogsView = lazy(() => import('../features/logs/LogsView').then(m => ({ default: m.LogsView })));
const UsageStatsView = lazy(() => import('../features/stats/UsageStatsView').then(m => ({ default: m.UsageStatsView })));
const ServersView = lazy(() => import('../features/servers/ServersView').then(m => ({ default: m.ServersView })));
const ProviderModelsSection = lazy(() => import('../features/models/ProviderModelsSection').then(m => ({ default: m.ProviderModelsSection })));
const DreamsView = lazy(() => import('../features/dreams/DreamsView').then(m => ({ default: m.DreamsView })));
const DreamsSettingsCard = lazy(() => import('../features/dreams/DreamsView').then(m => ({ default: m.DreamsSettingsCard })));

/** Settings sections the admin settings search lists, in page order (read-only Advanced and per-item Providers excluded). */
const SEARCHABLE_SETTINGS_SUBTABS: readonly SettingsSubTab[] = ['ai', 'chat', 'appearance', 'features', 'integrations'];

function isTextEntryTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

interface Stats {
    processCount: number | null;
    totalBytes: number | null;
}

const WELCOME_RESET_PROGRESS = { hasRunWorkflow: false, hasUsedChat: false, settingsVisited: false, dismissed: false, hasCompletedTour: false };

export function AdminPanel() {
    const { toasts, addToast, removeToast } = useToast();
    // Stable, so panels that load on mount don't refetch on every AdminPanel render.
    const toastError = useCallback((msg: string) => addToast(msg, 'error'), [addToast]);
    const { state, dispatch } = useApp();
    const { updateOnboarding } = useOnboardingPreferences();
    // Server-owned reads/writes go to the Admin target; see adminTarget.tsx.
    const adminServer = useAdminServer();
    const localBadge = useAdminLocalBadge('Global');
    const activeTab = state.activeAdminSubTab;
    // Settings sub-tab (only meaningful when activeTab === 'settings'). The
    // initial value is derived from the URL so refreshing on
    // `#admin/settings/<sub>` lands on the same section.
    const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>(() => {
        if (typeof window === 'undefined') return DEFAULT_SETTINGS_SUBTAB;
        return parseSettingsSubTabFromHash(window.location.hash) ?? DEFAULT_SETTINGS_SUBTAB;
    });
    // `state.activeTab` is the dashboard-level route. When set to a tool
    // route (skills/logs/stats/models/servers) the right panel hosts the
    // corresponding view embedded inside the admin shell.
    const activeDashboardTab = state.activeTab;
    const activeToolItem = TOOL_NAV_LOOKUP.get(activeDashboardTab) ?? null;
    const isToolEmbedded = activeToolItem !== null;
    // Sidebar settings search. A non-blank query replaces the page with every
    // matching setting, each editable in place (see adminSettingsSearch).
    const [settingsQuery, setSettingsQuery] = useState('');
    const searching = parseSettingsQuery(settingsQuery).length > 0;
    const searchInputRef = useRef<HTMLInputElement>(null);
    const searchResultsRef = useRef<HTMLDivElement>(null);
    const [searchMatchCount, setSearchMatchCount] = useState(0);
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || isTextEntryTarget(event.target)) return;
            event.preventDefault();
            searchInputRef.current?.focus();
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, []);
    // Count visible result rows, including ones that appear later (lazy cards,
    // rows revealed by a dependsOn toggle).
    useEffect(() => {
        const root = searchResultsRef.current;
        if (!searching || !root) return;
        const update = () => setSearchMatchCount(root.querySelectorAll('.ar-row').length);
        update();
        const observer = new MutationObserver(update);
        observer.observe(root, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, [searching]);
    const handleTabChange = useCallback((tab: AdminSubTab) => {
        dispatch({ type: 'SET_ADMIN_SUB_TAB', tab });
        // Admin rows always land on the admin shell — make sure the dashboard
        // tab leaves any embedded tool view.
        dispatch({ type: 'SET_ACTIVE_TAB', tab: 'admin' });
        const suffix = tab === 'settings' && settingsSubTab !== DEFAULT_SETTINGS_SUBTAB
            ? `admin/${tab}/${settingsSubTab}`
            : `admin/${tab}`;
        window.location.hash = suffix;
    }, [dispatch, settingsSubTab]);
    const handleSettingsSubTabChange = useCallback((sub: SettingsSubTab) => {
        dispatch({ type: 'SET_ADMIN_SUB_TAB', tab: 'settings' });
        dispatch({ type: 'SET_ACTIVE_TAB', tab: 'admin' });
        setSettingsSubTab(sub);
        const suffix = sub === DEFAULT_SETTINGS_SUBTAB ? 'admin/settings' : `admin/settings/${sub}`;
        window.location.hash = suffix;
    }, [dispatch]);

    useEffect(() => {
        if (typeof window === 'undefined') return;
        const onHash = () => {
            const parsed = parseSettingsSubTabFromHash(window.location.hash);
            if (parsed) setSettingsSubTab(parsed);
        };
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    useEffect(() => {
        // Onboarding progress belongs to this desktop's dashboard, not the target.
        if (!readEffortTierSettingsTarget() && !adminServer.isRemote && !state.onboardingProgress?.settingsVisited) {
            void updateOnboarding({ settingsVisited: true }).catch(() => { });
        }
    }, []);

    // Storage stats
    const [stats, setStats] = useState<Stats | null>(null);
    const [statsLoading, setStatsLoading] = useState(true);

    // Config
    const [config, setConfig] = useState<any>(null);
    const [configLoading, setConfigLoading] = useState(true);
    const [configError, setConfigError] = useState<string | null>(null);

    // AI & Execution + Chat Experience cards — form values, validation, dirty
    // state, and updateConfig payloads live in the controller hook.
    const configFormCtl = useAdminConfigForm({ addToast });

    // Appearance & Navigation card — global preferences + the two config-backed
    // display values (task-card density, history grouping).
    const prefsCtl = useAdminPreferencesForm({ addToast });

    // Server name
    // Workspace Features card — registry-driven values, live search, dirty
    // state, and runtime-config patching all live in the controller hook.
    const features = useAdminFeatureSettings({ addToast });
    // The Chat Style card inside the Chat tab is gated on the composer style
    // selector: with the flag off there is no style to configure.
    // `features.chatStyleSelector` reads as off until the config lands, which
    // is fine here because the cards only render after the load.
    const chatStyleSelectorEnabled = features.featureValues['features.chatStyleSelector'] === true;

    // Chat Style section — the default style plus (later) per-style prompt
    // text. Kept out of the registry-driven Features card because the prompt
    // editors are multiline free text.
    const chatStyle = useAdminChatStyleSettings({ addToast });
    // AI Provider page (non-container Agents tab) — default provider, enable
    // flags, Auto routing, availability, SDK install polling, and quotas.
    const providers = useAdminProviderSettings({
        addToast,
        quotaActive: activeTab === 'agents' && !isContainerMode(),
    });
    // Dreams tab config + provider activity (Knowledge nav group). Loaded with
    // the rest of the admin config; edited + saved from the Dreams tab.
    const dreams = useDreamsAdminConfig({
        addToast,
        activityActive: activeDashboardTab === 'dreams-admin' && !isContainerMode(),
    });
    const serverRuntime = useServerRuntime({ addToast, onSaved: setConfig });

    // Every unsaved server-owned draft in the shell, whichever page is
    // visible, guards a machine switch (Save / Discard / Cancel).
    useAdminDirtyGuard('ai-exec', { label: 'AI & Execution', dirty: configFormCtl.aiExecDirty, saving: configFormCtl.aiExecSaving, save: configFormCtl.handleSaveAiExec });
    useAdminDirtyGuard('chat', { label: 'Chat', dirty: configFormCtl.chatDirty, saving: configFormCtl.chatSaving, save: configFormCtl.handleSaveChat });
    useAdminDirtyGuard('chat-style', { label: 'Chat style', dirty: chatStyle.dirty, saving: chatStyle.saving, save: chatStyle.handleSave });
    useAdminDirtyGuard('appearance', { label: 'Appearance', dirty: prefsCtl.appearanceDirty, saving: prefsCtl.appearanceSaving, save: prefsCtl.handleSaveAppearance });
    useAdminDirtyGuard('default-provider', { label: 'AI Provider', dirty: providers.defaultProviderDirty, saving: providers.defaultProviderSaving, save: providers.handleSaveDefaultProvider });
    useAdminDirtyGuard('dreams', { label: 'Dreams', dirty: dreams.dreamsDirty, saving: dreams.dreamsSaving, save: dreams.handleSaveDreams });
    useAdminDirtyGuard('server-name', { label: 'Server name', dirty: serverRuntime.serverNameDirty, saving: serverRuntime.serverNameSaving, save: serverRuntime.handleSaveServerName });
    const dirtyFeatureTabs = GUARDED_FEATURE_TABS.filter(({ tab }) => features.isTabDirty(tab));
    useAdminDirtyGuard('features', {
        label: dirtyFeatureTabs.map(t => t.label).join(', ') || 'Feature settings',
        dirty: dirtyFeatureTabs.length > 0,
        saving: features.savingTab !== null,
        save: async () => {
            for (const { tab } of dirtyFeatureTabs) await features.handleSaveTab(tab);
        },
    });

    // Ctrl/Cmd+S saves every dirty draft card on the visible admin page: a
    // Settings section card plus its registry feature card, Server display
    // name, and the embedded Dreams config. AI Provider and Prompts own their
    // nested targets. Link handlers persist on change
    // and provider credentials save per item, so Providers only suppresses the
    // browser dialog. Advanced (read-only) and action/immediate-save pages are
    // left to the browser.
    const featureTarget = (tab: FeatureSettingTab): AdminSaveShortcutTarget => ({
        dirty: features.isTabDirty(tab),
        saving: features.savingTab === tab,
        onSave: () => features.handleSaveTab(tab),
    });
    const settingsSaveTargets: Record<Exclude<SettingsSubTab, 'advanced'>, AdminSaveShortcutTarget[]> = {
        ai: [{ dirty: configFormCtl.aiExecDirty, saving: configFormCtl.aiExecSaving, onSave: configFormCtl.handleSaveAiExec }, featureTarget('ai')],
        chat: [
            { dirty: configFormCtl.chatDirty, saving: configFormCtl.chatSaving, onSave: configFormCtl.handleSaveChat },
            ...(chatStyleSelectorEnabled ? [{ dirty: chatStyle.dirty, saving: chatStyle.saving, onSave: chatStyle.handleSave }] : []),
            featureTarget('chat'),
        ],
        appearance: [{ dirty: prefsCtl.appearanceDirty, saving: prefsCtl.appearanceSaving, onSave: prefsCtl.handleSaveAppearance }, featureTarget('appearance')],
        features: [featureTarget('features')],
        integrations: [featureTarget('integrations')],
        providers: [],
    };
    const dreamsTarget: AdminSaveShortcutTarget = { dirty: dreams.dreamsDirty, saving: dreams.dreamsSaving, onSave: dreams.handleSaveDreams };
    const saveShortcutTargets: AdminSaveShortcutTarget[] | null = searching
        // Search results span every section, so Ctrl/Cmd+S saves them all.
        ? [...Object.values(settingsSaveTargets).flat(), featureTarget('browser'), featureTarget('sandboxes'), featureTarget('voice'), featureTarget('teamsMessages'), featureTarget('teams'), dreamsTarget, { dirty: serverRuntime.serverNameDirty, saving: serverRuntime.serverNameSaving, onSave: serverRuntime.handleSaveServerName }]
        : activeTab === 'settings' && !isToolEmbedded && settingsSubTab !== 'advanced'
            ? settingsSaveTargets[settingsSubTab]
            : activeTab === 'server' && !isToolEmbedded
                ? [{ dirty: serverRuntime.serverNameDirty, saving: serverRuntime.serverNameSaving, onSave: serverRuntime.handleSaveServerName }]
                // Teams connection settings save through their own actions and
                // desktop browser preferences save immediately; Ctrl/Cmd+S only
                // saves those pages' registry feature toggles.
                : activeTab === 'messaging' && !isToolEmbedded
                    ? [featureTarget('teamsMessages'), featureTarget('teams')]
                    : activeTab === 'browser' && !isToolEmbedded
                        ? [featureTarget('browser')]
                        : activeTab === 'sandboxes' && !isToolEmbedded
                            ? [featureTarget('sandboxes')]
                        : activeTab === 'voice' && !isToolEmbedded
                            ? [featureTarget('voice')]
                        : activeToolItem?.tab === 'dreams-admin'
                            ? [dreamsTarget]
                            : null;
    useAdminSaveShortcut(saveShortcutTargets !== null, saveShortcutTargets ?? []);

    // Link handlers — shared module-level state via hook
    const [linkHandlersConfig, setHandlerEnabled] = useLinkHandlers();

    // Restart is broken inside the Electron desktop shell: the server exits with
    // code 75 expecting an external supervisor to re-fork it, but coc-desktop has
    // no such supervisor, so the server never comes back. Hide the restart
    // controls there until a desktop-side supervisor is wired up. The plumbing
    // (handleRestart / AdminService.RestartServer) stays intact for the web/CLI-served path.
    const isDesktop = isDesktopShell();

    // Version info
    const [versionInfo, setVersionInfo] = useState<{ version: string; commit: string } | null>(null);

    // Relaunch welcome
    const [relaunchingWelcome, setRelaunchingWelcome] = useState(false);

    // Sync settings (Integrations sub-tab)
    const [syncGitRemote, setSyncGitRemote] = useState('');
    const [syncIntervalMinutes, setSyncIntervalMinutes] = useState('5');
    const [syncSnapshot, setSyncSnapshot] = useState({ gitRemote: '', intervalMinutes: '5' });

    const loadStats = useCallback(async () => {
        setStatsLoading(true);
        try {
            const data = await adminApi(adminServer.client).getDataStats();
            setStats({ processCount: data.processes, totalBytes: null });
        } catch {
            setStats(null);
        } finally {
            setStatsLoading(false);
        }
    }, [adminServer]);

    const loadConfig = useCallback(async () => {
        setConfigLoading(true);
        setConfigError(null);
        try {
            const data = await getServerConfig(adminServer.client);
            setConfig(data);
            const resolved = data.resolved ?? {};
            configFormCtl.hydrate(resolved);
            prefsCtl.hydrateFromConfig(resolved);
            features.hydrate(resolved);
            chatStyle.hydrate(resolved);
            dreams.hydrate(resolved);
            providers.hydrate(resolved);
            const sync = (resolved as { sync?: { gitRemote?: string; intervalMinutes?: number } }).sync;
            const sgr = sync?.gitRemote ?? '';
            const sim = String(sync?.intervalMinutes ?? 5);
            setSyncGitRemote(sgr);
            setSyncIntervalMinutes(sim);
            setSyncSnapshot({ gitRemote: sgr, intervalMinutes: sim });
        } catch (err: unknown) {
            const detail = getSpaCocClientErrorMessage(err, '');
            setConfigError(detail ? `Failed to load configuration: ${detail}` : 'Failed to load configuration');
        } finally {
            setConfigLoading(false);
        }
    }, [adminServer, configFormCtl.hydrate, prefsCtl.hydrateFromConfig, features.hydrate, chatStyle.hydrate, dreams.hydrate, providers.hydrate]);

    const loadPreferences = useCallback(async () => {
        try {
            const data = await getUserPreferences(adminServer.client);
            prefsCtl.hydrateFromPreferences(data);
        } catch { /* ignore */ }
    }, [adminServer, prefsCtl.hydrateFromPreferences]);

    useEffect(() => {
        loadStats();
        loadConfig();
        loadPreferences();
        getServerInfo(adminServer.client)
            .then(info => { if (info.version) setVersionInfo({ version: info.version, commit: info.commit ?? '' }); })
            .catch(() => { });
    }, [adminServer, loadStats, loadConfig, loadPreferences]);

    // Hydrate the server display-name field whenever the config (re)loads.
    useEffect(() => {
        if (config === null) return;
        serverRuntime.hydrateServerName(config?.resolved?.serve?.serverName ?? '');
    }, [config, serverRuntime.hydrateServerName]);

    const handleRelaunchWelcome = useCallback(async () => {
        setRelaunchingWelcome(true);
        try {
            await patchGlobalPreferences({
                hasSeenWelcome: false,
                onboardingProgress: WELCOME_RESET_PROGRESS,
                dismissedTips: [],
            });
            dispatch({
                type: 'SET_WELCOME_PREFERENCES',
                payload: {
                    hasSeenWelcome: false,
                    onboardingProgress: WELCOME_RESET_PROGRESS,
                    dismissedTips: [],
                },
            });
            addToast('Welcome tour will appear on next page load', 'success');
        } catch (err: any) {
            addToast(err.message || 'Failed to reset welcome tour', 'error');
        } finally {
            setRelaunchingWelcome(false);
        }
    }, [addToast, dispatch]);

    const sources: Record<string, string> = config?.sources ?? {};
    const resolved = config?.resolved ?? {};
    const defaults: Record<string, unknown> = config?.defaults ?? {};

    const isDefaultValue = useCallback((key: string): boolean | undefined => {
        if (!config?.defaults) return undefined;
        const current = resolveNestedValue(resolved, key);
        const def = defaults[key];
        return current === def;
    }, [config?.defaults, resolved, defaults]);

    // Path defaults follow the data dir the server actually runs with.
    const sandboxesDefault = dataDirPath(config?.dataDir, 'sandboxes');
    const featurePlaceholders = sandboxesDefault ? { 'sandboxes.location': sandboxesDefault } : undefined;

    // Registry toggles placed on a settings tab render in their own section
    // card below that tab's existing card(s).
    const renderTabFeatures = (tab: FeatureSettingTab, title?: string, description?: string, testId?: string) => (
        <TabFeatureSettingsCard
            tab={tab}
            title={title}
            description={description}
            data-testid={testId}
            featureValues={features.featureValues}
            setFeatureValues={features.setFeatureValues}
            dirty={features.isTabDirty(tab)}
            saving={features.savingTab === tab}
            onSave={() => { void features.handleSaveTab(tab); }}
            onCancel={() => features.handleCancelTab(tab)}
            sources={sources}
            isDefaultValue={isDefaultValue}
            placeholders={featurePlaceholders}
        />
    );
    const renderBrowserFeatures = () => renderTabFeatures(
        'browser',
        'Browser features',
        'AI browser control and in-app page behavior. Saved to this server\'s config, separately from the desktop preferences.',
    );
    const renderServerRuntime = () => (
        <ServerRuntimePanel
            config={config}
            resolved={resolved}
            versionInfo={versionInfo}
            isContainer={isContainerMode()}
            isDesktop={isDesktop}
            sources={sources}
            isDefaultValue={isDefaultValue}
            addToast={addToast}
            serverName={serverRuntime.serverName}
            serverNameDirty={serverRuntime.serverNameDirty}
            serverNameSaving={serverRuntime.serverNameSaving}
            setServerName={serverRuntime.setServerName}
            handleSaveServerName={serverRuntime.handleSaveServerName}
            restarting={serverRuntime.restarting}
            restartStatus={serverRuntime.restartStatus}
            handleRestart={serverRuntime.handleRestart}
        />
    );

    const renderSandboxSettings = () => renderTabFeatures(
        'sandboxes',
        'Sandboxes',
        'Where sandboxes and Git worktrees are made, and whether other CoC servers can run project chats here.',
    );
    const renderVoiceFeatures = () => renderTabFeatures(
        'voice',
        'Voice dictation',
        'Turn on the mic button and pick the transcription engine.',
    );
    const renderMessagesToggle = () => renderTabFeatures(
        'teamsMessages',
        'Messages',
        'Turn the Teams chats Messages view on or off for this server. When off, CoC does not sync or watch your Teams chats.',
        'admin-teams-messages-card',
    );
    const renderTeamsFeatures = () => renderTabFeatures(
        'teams',
        'Teams features',
        'Optional Teams behavior. Turning a feature on shows its extra settings. Saved separately from the connection.',
    );

    // One Configure → Settings section's cards. Settings search renders every
    // section through this at once and lets each row filter itself.
    const renderSettingsSection = (sub: SettingsSubTab) => (
        <>
            {/* ── AI & Execution ── */}
            {sub === 'ai' && (
                <>
                    <AiExecutionCard
                        configForm={configFormCtl.configForm}
                        setConfigForm={configFormCtl.setConfigForm}
                        dirty={configFormCtl.aiExecDirty}
                        saving={configFormCtl.aiExecSaving}
                        onSave={configFormCtl.handleSaveAiExec}
                        onCancel={configFormCtl.handleCancelAiExec}
                        sources={sources}
                        isDefaultValue={isDefaultValue}
                    />
                    {renderTabFeatures('ai')}
                </>
            )}

            {/* ── Chat Experience ── */}
            {sub === 'chat' && (
                <>
                    <ChatExperienceCard
                        chatFollowUpEnabled={configFormCtl.chatFollowUpEnabled}
                        setChatFollowUpEnabled={configFormCtl.setChatFollowUpEnabled}
                        chatFollowUpCount={configFormCtl.chatFollowUpCount}
                        setChatFollowUpCount={configFormCtl.setChatFollowUpCount}
                        chatAskUserEnabled={configFormCtl.chatAskUserEnabled}
                        setChatAskUserEnabled={configFormCtl.setChatAskUserEnabled}
                        dirty={configFormCtl.chatDirty}
                        saving={configFormCtl.chatSaving}
                        onSave={configFormCtl.handleSaveChat}
                        onCancel={configFormCtl.handleCancelChat}
                        sources={sources}
                        isDefaultValue={isDefaultValue}
                    />
                    {chatStyleSelectorEnabled && (
                        <ChatStyleSettingsCard
                            defaultChatStyle={chatStyle.defaultChatStyle}
                            setDefaultChatStyle={chatStyle.setDefaultChatStyle}
                            selectorEnabled={chatStyleSelectorEnabled}
                            prompts={chatStyle.prompts}
                            setPrompt={chatStyle.setPrompt}
                            resetPrompt={chatStyle.resetPrompt}
                            isPromptCustomized={chatStyle.isPromptCustomized}
                            dirty={chatStyle.dirty}
                            saving={chatStyle.saving}
                            onSave={chatStyle.handleSave}
                            onCancel={chatStyle.handleCancel}
                            sources={sources}
                            isDefaultValue={isDefaultValue}
                        />
                    )}
                    {renderTabFeatures('chat')}
                </>
            )}

            {/* ── Appearance & Navigation ── every UI preference and
                UI-only feature toggle, grouped; the two cards keep their
                own Save/Cancel and Ctrl+S saves both. */}
            {sub === 'appearance' && (
                <>
                    {!searching && <AppearanceSectionNav />}
                    <AppearanceCard
                        theme={prefsCtl.theme}
                        setTheme={prefsCtl.setTheme}

                        reposSidebarCollapsed={prefsCtl.reposSidebarCollapsed}
                        setReposSidebarCollapsed={prefsCtl.setReposSidebarCollapsed}
                        htmlEmbedEnabled={prefsCtl.htmlEmbedEnabled}
                        setHtmlEmbedEnabled={prefsCtl.setHtmlEmbedEnabled}
                        promptAutocompleteEnabled={prefsCtl.promptAutocompleteEnabled}
                        setPromptAutocompleteEnabled={prefsCtl.setPromptAutocompleteEnabled}
                        promptAutocompleteAiEnabled={prefsCtl.promptAutocompleteAiEnabled}
                        setPromptAutocompleteAiEnabled={prefsCtl.setPromptAutocompleteAiEnabled}
                        taskCardDensity={prefsCtl.taskCardDensity}
                        setTaskCardDensity={prefsCtl.setTaskCardDensity}
                        historyGrouping={prefsCtl.historyGrouping}
                        setHistoryGrouping={prefsCtl.setHistoryGrouping}
                        showReportIntent={prefsCtl.showReportIntent}
                        setShowReportIntent={prefsCtl.setShowReportIntent}
                        toolCompactness={prefsCtl.toolCompactness}
                        setToolCompactness={prefsCtl.setToolCompactness}
                        dirty={prefsCtl.appearanceDirty}
                        saving={prefsCtl.appearanceSaving}
                        onSave={prefsCtl.handleSaveAppearance}
                        onCancel={prefsCtl.handleCancelAppearance}
                        sources={sources}
                        isDefaultValue={isDefaultValue}
                    />
                    {renderTabFeatures(
                        'appearance',
                        'Interface features',
                        'Optional layout, chat, and editor interface behavior.',
                    )}
                </>
            )}

            {/* ── Workspace Features ── */}
            {sub === 'features' && (
                renderTabFeatures(
                    'features',
                    'Workspace Features',
                    'Enable or disable optional dashboard features.',
                    'settings-features',
                )
            )}

            {/* ── Link Handlers (Integrations) ── */}
            {sub === 'integrations' && (
                <>
                    <SettingsCard
                        title="Link handlers"
                        badge={localBadge}
                        description="Open specific URLs in desktop apps instead of a browser tab. Requires the desktop app to be installed."
                        data-testid="settings-link-handlers"
                    >
                        {getLinkHandlersMeta().map(meta => (
                            <AdminRow key={meta.name} name={meta.label} hint={meta.description}>
                                <AdminToggle
                                    checked={linkHandlersConfig[meta.name] === true}
                                    onChange={checked => setHandlerEnabled(meta.name, checked)}
                                    data-testid={`toggle-link-handler-${meta.name}`}
                                />
                            </AdminRow>
                        ))}
                    </SettingsCard>
                    {renderTabFeatures('integrations')}
                </>
            )}

            {/* ── Providers (credentials) ── */}
            {sub === 'providers' && (
                <AccountsSection
                    onError={toastError}
                    onSuccess={msg => addToast(msg, 'success')}
                />
            )}
            {sub === 'providers' && (
                <section className="ar-card" data-testid="settings-providers">
                    <div style={{ padding: 4 }}>
                        <ProviderTokensSection
                            onError={toastError}
                            onSuccess={msg => addToast(msg, 'success')}
                        />
                    </div>
                </section>
            )}

            {/* ── Advanced & Recovery ── */}
            {sub === 'advanced' && (
                <SettingsCard
                    title="Advanced & Recovery"
                    badge="Advanced"
                    description="Read-only diagnostics and recovery actions."
                    data-testid="settings-advanced"
                >
                    <AdminRow name="Approve Permissions" hint={<>Resolved value from your environment.</>}>
                        <span className="ar-mono ar-muted" style={{ fontSize: 12.5 }}>{String(resolved.approvePermissions ?? '—')}</span>
                        <SourceBadge source={sources['approvePermissions']} isDefault={isDefaultValue('approvePermissions')} />
                    </AdminRow>
                    <AdminRow name="MCP Config" hint="Path to the MCP servers config loaded at startup.">
                        <span className="ar-mono ar-muted" style={{ fontSize: 12.5 }}>{String(resolved.mcpConfig ?? '—')}</span>
                        <SourceBadge source={sources['mcpConfig']} isDefault={isDefaultValue('mcpConfig')} />
                    </AdminRow>
                    <AdminRow name="Persist" hint="Whether sessions are persisted to disk.">
                        <span className="ar-mono ar-muted" style={{ fontSize: 12.5 }}>{String(resolved.persist ?? '—')}</span>
                        <SourceBadge source={sources['persist']} isDefault={isDefaultValue('persist')} />
                    </AdminRow>
                    {SHOW_WELCOME_TUTORIAL && (
                        <AdminRow
                            name={localBadge === 'This desktop' ? 'Welcome Tour (this desktop)' : 'Welcome Tour'}
                            hint="Re-show the welcome modal and reset onboarding progress."
                        >
                            <button
                                type="button"
                                className="ar-btn ar-btn-secondary ar-btn-sm"
                                onClick={handleRelaunchWelcome}
                                disabled={relaunchingWelcome}
                                data-testid="relaunch-welcome-btn"
                            >
                                {relaunchingWelcome && <Spinner size="sm" />}
                                Relaunch Welcome Tour
                            </button>
                        </AdminRow>
                    )}
                </SettingsCard>
            )}
        </>
    );

    // Rendered in the sidebar, and in the topbar when the narrow layout hides the sidebar.
    const renderSearchBox = (placement: 'sidebar' | 'topbar') => (
        <div className="ar-settings-search" role="search">
            <span className="ar-settings-search-icon" aria-hidden="true">🔍</span>
            <input
                ref={placement === 'sidebar' ? searchInputRef : undefined}
                type="text"
                className="ar-settings-search-input"
                placeholder="Search settings"
                value={settingsQuery}
                onChange={e => setSettingsQuery(e.target.value)}
                onKeyDown={e => {
                    // Esc clears the query; on an empty box it falls through (e.g. closes the dialog).
                    if (e.key !== 'Escape' || !settingsQuery) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setSettingsQuery('');
                }}
                aria-label="Search settings"
                data-testid={placement === 'sidebar' ? 'admin-settings-search-input' : 'admin-settings-search-input-mobile'}
            />
            {settingsQuery ? (
                <button
                    type="button"
                    className="ar-settings-search-clear"
                    onClick={() => setSettingsQuery('')}
                    title="Clear search"
                    aria-label="Clear search"
                    data-testid={placement === 'sidebar' ? 'admin-settings-search-clear' : undefined}
                >
                    ✕
                </button>
            ) : (
                <kbd className="ar-settings-search-kbd" title="Press / to search">/</kbd>
            )}
        </div>
    );

    const handleToolNavClick = useCallback((tab: DashboardTab) => {
        dispatch({ type: 'SET_ACTIVE_TAB', tab });
        window.location.hash = '#' + tab;
    }, [dispatch]);

    // Sidebar nav groups are pure policy — container mode and the runtime
    // `serversEnabled` gate are passed as explicit inputs (see adminNavigation).
    const navGroups = buildAdminNavGroups({ isContainer: isContainerMode(), serversEnabled: adminServer.serversEnabled });

    const handleNavItemClick = useCallback((item: AdminNavItem) => {
        setSettingsQuery('');
        switch (item.action.kind) {
            case 'settings':
                handleSettingsSubTabChange(item.action.subTab);
                return;
            case 'admin':
                handleTabChange(item.action.tab);
                return;
            case 'tool':
                handleToolNavClick(item.action.tab);
                return;
        }
    }, [handleSettingsSubTabChange, handleTabChange, handleToolNavClick]);

    const handleNavSelectChange = (key: string) => {
        const item = navGroups.flatMap(group => group.items).find(candidate => candidate.key === key);
        if (item) {
            handleNavItemClick(item);
        }
    };

    const { activeNavKey, activeTabLabel, activeBreadcrumbGroup, activePageDescription } = deriveActiveNav({
        isContainer: isContainerMode(),
        isToolEmbedded,
        activeDashboardTab,
        activeTab,
        settingsSubTab,
    });

    return (
        // Bounded, non-scrolling outer container: `.admin-redesign` fills the
        // dialog body and clips, so only `.ar-main` scrolls.
        <div id="view-admin" className="admin-redesign" data-testid="admin-scroll-container">
            <div id="admin-page-content" className="ar-shell">
                {/* ── Sidebar ── */}
                <aside className="ar-sidebar" aria-label="Admin sections">
                    <div className="ar-sidebar-head">
                        <div className="ar-brand">
                            <div className="ar-brand-logo" aria-hidden="true" />
                            <div className="ar-brand-text">
                                <span className="ar-brand-name">CoC Admin</span>
                                <span className="ar-brand-sub">{adminServer.isRemote ? `${adminServer.label}${versionInfo?.version ? ` · v${versionInfo.version}` : ''}` : versionInfo?.version ? `v${versionInfo.version}` : 'Local server'}</span>
                            </div>
                        </div>
                    </div>

                    {renderSearchBox('sidebar')}

                    <div className="ar-sidebar-nav">
                        {navGroups.map(group => (
                            <nav key={group.label} className="ar-nav-group" aria-label={group.label}>
                                <div className="ar-nav-group-label">{group.label}</div>
                                {group.items.map(item => {
                                    const isActive = !searching && activeNavKey === item.key;
                                    const isTool = item.action.kind === 'tool';
                                    return (
                                        <button
                                            key={item.key}
                                            id={isTool ? item.testId : undefined}
                                            type="button"
                                            className={`ar-nav-item${isActive ? ' is-active' : ''}`}
                                            onClick={() => handleNavItemClick(item)}
                                            data-testid={item.testId}
                                            data-tab={isTool ? item.action.tab : undefined}
                                            aria-label={item.label}
                                            aria-current={isActive ? 'page' : undefined}
                                            title={item.label}
                                        >
                                            <span className="ar-nav-icon" aria-hidden="true">{item.icon}</span>
                                            <span className="ar-nav-label">{item.label}</span>
                                        </button>
                                    );
                                })}
                            </nav>
                        ))}
                    </div>

                    <div className="ar-sidebar-foot">
                        {/* Hidden in the Electron desktop shell: exit-75 restart has no
                            supervisor there, so clicking it kills the server for good. */}
                        {!isDesktop && (
                            <button
                                type="button"
                                className="ar-sidebar-restart"
                                onClick={serverRuntime.handleRestart}
                                disabled={serverRuntime.restarting}
                                data-testid="sidebar-restart-btn"
                                title={serverRuntime.restarting ? serverRuntime.restartStatus : 'Rebuild & restart the CoC server'}
                            >
                                {serverRuntime.restarting ? <><Spinner size="sm" /> Restarting…</> : '↻ Restart Server'}
                            </button>
                        )}
                    </div>

                    {/* No status/action cluster here: admin is an overlay dialog,
                        so the page behind it keeps its own dock (global or
                        sidebar). Docking a second one in this sidebar would show
                        two clusters at once — and an admin gear inside admin. */}
                </aside>

                {/* ── Main pane ── */}
                <main className={`ar-main${isToolEmbedded ? ' ar-main--embed' : ''}`}>
                    <header className="ar-topbar">
                        <nav className="ar-breadcrumb" aria-label="Breadcrumb">
                            {searching ? (
                                <span className="ar-crumb-now">Search settings</span>
                            ) : isToolEmbedded && activeToolItem ? (
                                <>
                                    <span className="ar-crumb">{activeBreadcrumbGroup}</span>
                                    <span className="ar-crumb-sep">/</span>
                                    <span className="ar-crumb-now">{activeToolItem.label}</span>
                                </>
                            ) : (
                                <>
                                    <span className="ar-crumb">{activeBreadcrumbGroup}</span>
                                    <span className="ar-crumb-sep">/</span>
                                    <span className="ar-crumb-now">{activeTabLabel}</span>
                                </>
                            )}
                        </nav>
                        <select
                            className="ar-tab-select ar-mobile-tab-select"
                            value={activeNavKey}
                            onChange={e => handleNavSelectChange(e.target.value)}
                            aria-label="Select admin section"
                        >
                            {navGroups.map(group => (
                                <optgroup key={group.label} label={group.label}>
                                    {group.items.map(item => (
                                        <option key={item.key} value={item.key}>{item.label}</option>
                                    ))}
                                </optgroup>
                            ))}
                        </select>
                        <AdminMachineSelector />
                        {renderSearchBox('topbar')}
                    </header>

                    {searching ? (
                        <div className="ar-page ar-search-results" ref={searchResultsRef} data-testid="admin-settings-search-results">
                            <header className="ar-search-head">
                                <h2 className="ar-search-title" data-testid="admin-settings-search-summary">
                                    {searchMatchCount === 0
                                        ? `No settings match “${settingsQuery.trim()}”`
                                        : `${searchMatchCount} ${searchMatchCount === 1 ? 'setting matches' : 'settings match'} “${settingsQuery.trim()}”`}
                                </h2>
                            </header>
                            {configLoading ? (
                                <section className="ar-card">
                                    <div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>
                                </section>
                            ) : configError ? (
                                <section className="ar-card">
                                    <div className="ar-section" style={{ color: 'var(--ar-danger)' }}>{configError}</div>
                                </section>
                            ) : (
                                <AdminSettingsSearchProvider query={settingsQuery}>
                                    {SEARCHABLE_SETTINGS_SUBTABS.map(sub => (
                                        <AdminSearchSection
                                            key={sub}
                                            label={`Configure › ${getSettingsSubTabMeta(sub).label}`}
                                            data-testid={`admin-settings-search-section-${sub}`}
                                        >
                                            {renderSettingsSection(sub)}
                                        </AdminSearchSection>
                                    ))}
                                    <AdminSearchSection label={getAdminTabLabel('server', isContainerMode())} data-testid="admin-settings-search-section-server">
                                        {renderServerRuntime()}
                                    </AdminSearchSection>
                                    <AdminSearchSection label={getAdminTabLabel('browser', isContainerMode())} data-testid="admin-settings-search-section-browser">
                                        <DesktopBrowserPreferences />
                                        {renderBrowserFeatures()}
                                    </AdminSearchSection>
                                    <AdminSearchSection label={getAdminTabLabel('sandboxes', isContainerMode())} data-testid="admin-settings-search-section-sandboxes">
                                        {renderSandboxSettings()}
                                    </AdminSearchSection>
                                    <AdminSearchSection label={getAdminTabLabel('voice', isContainerMode())} data-testid="admin-settings-search-section-voice">
                                        {renderVoiceFeatures()}
                                    </AdminSearchSection>
                                    <AdminSearchSection label={getAdminTabLabel('messaging', isContainerMode())} data-testid="admin-settings-search-section-teams">
                                        {renderMessagesToggle()}
                                        {renderTeamsFeatures()}
                                    </AdminSearchSection>
                                    <AdminSearchSection label="Dreams" data-testid="admin-settings-search-section-dreams">
                                        <Suspense fallback={null}>
                                            <DreamsSettingsCard
                                                config={dreams.dreamsForm}
                                                onConfigChange={patch => dreams.setDreamsForm(prev => ({ ...prev, ...patch }))}
                                                configDirty={dreams.dreamsDirty}
                                                configSaving={dreams.dreamsSaving}
                                                onSaveConfig={dreams.handleSaveDreams}
                                                onCancelConfig={dreams.handleCancelDreams}
                                            />
                                        </Suspense>
                                    </AdminSearchSection>
                                </AdminSettingsSearchProvider>
                            )}
                        </div>
                    ) : isToolEmbedded && activeToolItem ? (
                        <div className="ar-tool-embed" data-testid={`admin-tool-embed-${activeToolItem.tab}`}>
                            <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>}>
                                {activeToolItem.tab === 'skills' && <SkillsView />}
                                {activeToolItem.tab === 'dreams-admin' && <DreamsView
                                    config={dreams.dreamsForm}
                                    onConfigChange={patch => dreams.setDreamsForm(prev => ({ ...prev, ...patch }))}
                                    configDirty={dreams.dreamsDirty}
                                    configSaving={dreams.dreamsSaving}
                                    onSaveConfig={dreams.handleSaveDreams}
                                    onCancelConfig={dreams.handleCancelDreams}
                                    providerActivity={dreams.dreamProviderActivity}
                                    providerActivityError={dreams.dreamProviderActivityError}
                                    onRefreshProviderActivity={dreams.refreshDreamProviderActivity}
                                />}
                                {activeToolItem.tab === 'logs' && <LogsView />}
                                {activeToolItem.tab === 'stats' && <UsageStatsView />}
                                {activeToolItem.tab === 'servers' && <ServersView />}
                            </Suspense>
                        </div>
                    ) : (
                        <div className="ar-page">
                            {activePageDescription && (
                                <header className="ar-page-header">
                                    <div className="ar-page-header-row">
                                        <div>
                                            <p className="ar-page-desc">{activePageDescription}</p>
                                        </div>
                                    </div>
                                </header>
                            )}

                            <FeatureTip tipId="admin-intro" />

                            {/* ── Settings tab ── */}
                            {activeTab === 'settings' && (
                                <div className="space-y-3" data-testid="settings-cards">
                                    {/* Sub-tab bar — shown for the main settings sections (not advanced) */}
                                    {settingsSubTab !== 'advanced' && (
                                        <AdminSubtabRow ariaLabel="Settings sections" testId="settings-subtab-row" activeKey={settingsSubTab}>
                                            {SETTINGS_SUBTABS.filter(t => t.id !== 'advanced').map(tab => (
                                                <button
                                                    key={tab.id}
                                                    type="button"
                                                    role="tab"
                                                    className={`ar-subtab${(!isToolEmbedded && settingsSubTab === tab.id) ? ' is-active' : ''}`}
                                                    onClick={() => handleSettingsSubTabChange(tab.id)}
                                                    data-testid={`settings-subtab-${tab.id}`}
                                                    aria-selected={!isToolEmbedded && settingsSubTab === tab.id}
                                                >
                                                    <span className="ar-subtab-icon">{tab.icon}</span>
                                                    {tab.label}
                                                </button>
                                            ))}
                                        </AdminSubtabRow>
                                    )}
                                    {configLoading ? (
                                        <section className="ar-card">
                                            <div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>
                                        </section>
                                    ) : configError ? (
                                        <section className="ar-card">
                                            <div data-testid="admin-config-error" className="ar-section" style={{ color: 'var(--ar-danger)' }}>{configError}</div>
                                        </section>
                                    ) : (
                                        <>
                                            {renderSettingsSection(settingsSubTab)}
                                        </>
                                    )}
                                </div>
                            )}

                            {/* ── Browser ── desktop-installation preferences (saved
                                immediately through the desktop bridge) plus the
                                server-backed browser feature toggles. */}
                            {activeTab === 'browser' && (
                                <>
                                    <BrowserSectionNav />
                                    <DesktopBrowserPreferences />
                                    {/* Hidden until the admin config loads so edits are never overwritten by hydration. */}
                                    {!configLoading && !configError && renderBrowserFeatures()}
                                    <BrowserApprovedSites />
                                </>
                            )}

                            {/* ── Sandboxes ── registry settings on tab 'sandboxes'. */}
                            {activeTab === 'sandboxes' && !configLoading && !configError && <>{renderSandboxSettings()}<EnvironmentsCard /><SandboxDiskCard /><SandboxListCard /></>}
                            {/* ── Voice ── enable toggle + engine, then the
                                one-click model downloads and picker. */}
                            {activeTab === 'voice' && (
                                <>
                                    {!configLoading && !configError && renderVoiceFeatures()}
                                    <VoiceModelsCard addToast={addToast} />
                                </>
                            )}

                            {/* ── Plugins ── marketplaces, installs, global on/off. */}
                            {activeTab === 'plugins' && <PluginsPanel addToast={addToast} />}

                            {/* ── Data tab ── */}
                            {activeTab === 'data' && (
                                <DataOperationsPanel addToast={addToast} onDataChanged={loadStats} />
                            )}

                            {/* ── Server tab ── */}
                            {activeTab === 'server' && (
                                renderServerRuntime()
                            )}
                            {/* Desktop installation setting: renders only with the desktop bridge. */}
                            {activeTab === 'server' && <DesktopExecutablePaths />}
                            {activeTab === 'server' && <PhonePairingCard />}

                            {/* ── Prompts tab ── */}
                            {activeTab === 'prompts' && (
                                <section className="ar-card">
                                    <div style={{ padding: 16 }}>
                                        <PromptsPanel onError={toastError} />
                                    </div>
                                </section>
                            )}


                            {activeTab === 'agents' && isContainerMode() && (
                                <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>}>
                                    <AgentManagementPanel />
                                </Suspense>
                            )}

                            {activeTab === 'agents' && !isContainerMode() && (
                                <AIProviderPage
                                    defaultProvider={providers.defaultProvider}
                                    setDefaultProvider={providers.setDefaultProvider}
                                    codexEnabled={providers.codexEnabled}
                                    setCodexEnabled={providers.setCodexEnabled}
                                    claudeEnabled={providers.claudeEnabled}
                                    setClaudeEnabled={providers.setClaudeEnabled}
                                    opencodeEnabled={providers.opencodeEnabled}
                                    setOpencodeEnabled={providers.setOpencodeEnabled}
                                    freehandEnabled={providers.freehandEnabled}
                                    setFreehandEnabled={providers.setFreehandEnabled}
                                    autoAgentProviderRoutingEnabled={providers.autoAgentProviderRoutingEnabled}
                                    setAutoAgentProviderRoutingEnabled={providers.setAutoAgentProviderRoutingEnabled}
                                    autoRoutingConfig={providers.autoRoutingConfig}
                                    setAutoRoutingConfig={providers.setAutoRoutingConfig}
                                    providerAvailability={providers.providerAvailability}
                                    sdkInstallStatuses={providers.sdkInstallStatuses}
                                    sdkInstallErrors={providers.sdkInstallErrors}
                                    onInstallSdk={providers.handleInstallSdk}
                                    dirty={providers.defaultProviderDirty}
                                    saving={providers.defaultProviderSaving}
                                    onSave={providers.handleSaveDefaultProvider}
                                    onCancel={providers.handleCancelDefaultProvider}
                                    quotaData={providers.quotaData}
                                    quotaLoading={providers.quotaLoading}
                                    quotaError={providers.quotaError}
                                    onRefreshQuota={providers.handleRefreshQuota}
                                    sources={sources}
                                />
                            )}

                            {(activeTab === 'messaging' || activeTab === 'whatsapp') && isContainerMode() && (
                                <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>}>
                                    <IMSettingsSection />
                                </Suspense>
                            )}
                            {/* Messages on/off sits above the connection card so it's the first thing on the page. */}
                            {activeTab === 'messaging' && !configLoading && !configError && renderMessagesToggle()}
                            {activeTab === 'messaging' && !isContainerMode() && (
                                <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>}>
                                    <TeamsConnectionCard>
                                        <TeamsIc3StatusCard />
                                    </TeamsConnectionCard>
                                </Suspense>
                            )}
                            {/* Hidden until the admin config loads so edits are never overwritten by hydration. */}
                            {activeTab === 'messaging' && !configLoading && !configError && renderTeamsFeatures()}
                            {activeTab === 'whatsapp' && !isContainerMode() && (
                                <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>}>
                                    <WhatsAppConnectionCard />
                                </Suspense>
                            )}
                        </div>
                    )}
                </main>

                <ToastContainer toasts={toasts} removeToast={removeToast} />
            </div>
        </div>
    );
}

/** Resolve a dot-notation key against a nested object (e.g. "notes.enabled" -> resolved.notes.enabled). */
function resolveNestedValue(obj: Record<string, unknown>, key: string): unknown {
    const segments = key.split('.');
    let current: unknown = obj;
    for (const seg of segments) {
        if (typeof current !== 'object' || current === null) return undefined;
        current = (current as Record<string, unknown>)[seg];
    }
    return current;
}
