/**
 * adminNavigation — pure navigation policy for the admin shell.
 *
 * Owns settings sub-tab parsing, tab labels/icons/descriptions, sidebar nav group construction, active-key
 * derivation, breadcrumb group, page description, and mobile <select> option shaping. Everything here is a pure
 * function of its inputs, so the routing policy can be unit-tested without mounting `AdminPanel`.
 */
import type { AdminSubTab, DashboardTab } from '../types/dashboard';
import { matchesSettingsTerms } from './adminSettingsSearch';
import { tr } from '../../i18n';

// ── Settings sub-tabs ───────────────────────────────────────────────────────
// Pages whose content is plain settings cards. Each is its own sidebar row and
// maps to `#admin/settings/<id>`, so refreshes land on the same page.
export type SettingsSubTab = 'appearance' | 'chat' | 'ai' | 'features' | 'providers' | 'integrations';

export const SETTINGS_SUBTABS: { id: SettingsSubTab; label: string; icon: string }[] = [
    { id: 'appearance', label: tr('admin.appearance'), icon: '◐' },
    { id: 'chat', label: tr('common.chat'), icon: '◌' },
    { id: 'ai', label: tr('admin.aiBehavior'), icon: '✦' },
    { id: 'features', label: tr('admin.codeTools'), icon: '◫' },
    { id: 'providers', label: tr('admin.accounts'), icon: '◇' },
    { id: 'integrations', label: tr('admin.integrations'), icon: '⇄' },
];
export const DEFAULT_SETTINGS_SUBTAB: SettingsSubTab = 'appearance';
export const VALID_SETTINGS_SUBTABS = new Set<SettingsSubTab>(SETTINGS_SUBTABS.map(t => t.id));
export const SETTINGS_SUBTAB_DESCRIPTIONS: Record<SettingsSubTab, string> = {
    appearance: tr('admin.themeLayoutAndHowChatsFiles'),
    chat: tr('admin.suggestionsWritingStyleRetriesAndProject'),
    ai: tr('admin.workModesSafetyChecksAndLimits'),
    features: tr('admin.pullRequestsTerminalArtifactsAndData'),
    providers: tr('admin.gitHubAndAzureDevOpsAccountsUsed'),
    integrations: tr('admin.openLinksInDesktopAppsAnd'),
};

export function getSettingsSubTabMeta(subTab: SettingsSubTab): { id: SettingsSubTab; label: string; icon: string } {
    return SETTINGS_SUBTABS.find(t => t.id === subTab) ?? SETTINGS_SUBTABS[0];
}

export function parseSettingsSubTabFromHash(hash: string): SettingsSubTab | null {
    const parts = hash.replace(/^#/, '').split('/');
    if (parts[0] !== 'admin' || parts[1] !== 'settings') return null;
    const candidate = parts[2] as SettingsSubTab | undefined;
    if (!candidate) return DEFAULT_SETTINGS_SUBTAB;
    return VALID_SETTINGS_SUBTABS.has(candidate) ? candidate : null;
}

// ── Admin sub-tab meta ──────────────────────────────────────────────────────
const BASE_TAB_LABELS: Record<AdminSubTab, string> = {
    settings: tr('common.settings'),
    providers: tr('admin.accounts'),
    data: tr('admin.backupReset'),
    server: tr('admin.server'),
    phones: tr('admin.phones'),
    prompts: tr('admin.systemPrompts'),
    agents: tr('admin.aiProviders'),
    models: tr('admin.models'),
    messaging: tr('admin.teams'),
    slack: 'Slack',
    telegram: 'Telegram',
    whatsapp: 'WhatsApp',
    browser: tr('admin.browser'),
    sandboxes: tr('admin.sandboxes'),
    voice: tr('admin.voice'),
    plugins: tr('admin.plugins'),
};
const BASE_TAB_ICONS: Record<AdminSubTab, string> = {
    settings: '⚙',
    providers: '◇',
    data: '▦',
    server: '⌗',
    phones: '▯',
    prompts: '✎',
    agents: '◉',
    models: '▤',
    messaging: '✉',
    slack: '#',
    telegram: '➤',
    whatsapp: '☏',
    browser: '◎',
    sandboxes: '⧉',
    voice: '🎙',
    plugins: '⧈',
};
const BASE_TAB_DESCRIPTIONS: Record<AdminSubTab, string> = {
    settings: '',
    providers: '',
    data: tr('admin.exportOrImportYourDataOr'),
    server: tr('admin.inspectTheRunningCoCProcessChange'),
    phones: tr('admin.pairTheCoCPhoneAppsWith'),
    prompts: tr('admin.addInstructionsToEveryChatAnd'),
    agents: '',
    models: tr('admin.whichModelsEachProviderOffersIn'),
    messaging: tr('admin.connectATeamsChannelToCoC'),
    slack: tr('admin.readAndAnswerSlackInMessages'),
    telegram: tr('admin.readAndAnswerTelegramInMessages'),
    whatsapp: tr('admin.receiveCommandsAndChatMessagesIn'),
    browser: tr('admin.desktopBrowserEnginesSignInsAnd'),
    sandboxes: tr('admin.whereSandboxesAndGitWorktreesAre2'),
    voice: tr('admin.dictateIntoTheChatComposerDownload'),
    plugins: tr('admin.claudeCodeAndCopilotPluginsFrom'),
};

export function getAdminTabLabel(tab: AdminSubTab): string {
    return BASE_TAB_LABELS[tab];
}
export function getAdminTabIcon(tab: AdminSubTab): string {
    return BASE_TAB_ICONS[tab];
}
export function getAdminTabDescription(tab: AdminSubTab): string {
    return BASE_TAB_DESCRIPTIONS[tab];
}

// ── Embedded tool routes ────────────────────────────────────────────────────
// Each entry stays a top-level dashboard route (so deep links like `#skills`
// keep working), but the corresponding view is rendered inside the admin right
// panel. Sidebar grouping is defined by user task below, not by whether the
// destination is a config section or a tool route.
export interface ToolNavItem {
    id: string;
    tab: DashboardTab;
    label: string;
    icon: string;
    description: string;
}
export const ALL_TOOL_NAV_ITEMS: ToolNavItem[] = [
    { id: 'skills-toggle', tab: 'skills', label: tr('admin.skills'), icon: '⚡', description: tr('admin.installConfigureAndInspectAgentSkills') },
    { id: 'dreams-admin-toggle', tab: 'dreams-admin', label: tr('admin.dreams'), icon: '☾', description: tr('admin.enableDreamsTuneTheIdleReflection') },
    { id: 'logs-toggle', tab: 'logs', label: tr('admin.logs'), icon: '📋', description: tr('admin.liveAndHistoricalServerLogsStreamed') },
    { id: 'stats-toggle', tab: 'stats', label: tr('admin.usageCosts'), icon: '📊', description: tr('admin.aggregatedUsageStatisticsForChatsTokens') },
    { id: 'servers-toggle', tab: 'servers', label: tr('admin.servers'), icon: '🖥', description: tr('admin.browseRunningCoCServerInstancesAnd') },
];
export const TOOL_NAV_LOOKUP: ReadonlyMap<DashboardTab, ToolNavItem> = new Map(ALL_TOOL_NAV_ITEMS.map(item => [item.tab, item]));

// ── Nav item / group shapes ─────────────────────────────────────────────────
export type AdminNavAction =
    | { kind: 'settings'; subTab: SettingsSubTab }
    | { kind: 'admin'; tab: AdminSubTab }
    | { kind: 'tool'; tab: DashboardTab };

export interface AdminNavItem {
    key: string;
    label: string;
    icon: string;
    testId: string;
    action: AdminNavAction;
}

export interface AdminNavGroup {
    label: string;
    items: AdminNavItem[];
}

export function settingsNavItem(subTab: SettingsSubTab): AdminNavItem {
    const meta = getSettingsSubTabMeta(subTab);
    return {
        key: `settings:${subTab}`,
        label: meta.label,
        icon: meta.icon,
        testId: `settings-subtab-${subTab}`,
        action: { kind: 'settings', subTab },
    };
}

export function adminNavItem(tab: AdminSubTab): AdminNavItem {
    return {
        key: `admin:${tab}`,
        label: getAdminTabLabel(tab),
        icon: getAdminTabIcon(tab),
        testId: `admin-tab-${tab}`,
        action: { kind: 'admin', tab },
    };
}

export function toolNavItem(tab: DashboardTab): AdminNavItem {
    const item = TOOL_NAV_LOOKUP.get(tab);
    if (!item) {
        throw new Error(tr('admin.unknownAdminToolTabTab', { tab }));
    }
    return {
        key: `tool:${tab}`,
        label: item.label,
        icon: item.icon,
        testId: item.id,
        action: { kind: 'tool', tab },
    };
}

/**
 * Builds the sidebar nav groups. Every page is one row; there is no second level. The
 * Browser row always shows: its server-backed browser features apply everywhere, and its desktop-only preferences
 * render an availability state outside the desktop shell.
 */
export function buildAdminNavGroups(): AdminNavGroup[] {
    return [
        {
            label: tr('admin.general'),
            items: [settingsNavItem('appearance'), settingsNavItem('chat'), adminNavItem('voice')],
        },
        {
            label: tr('admin.ai'),
            items: [
                adminNavItem('agents'),
                adminNavItem('models'),
                settingsNavItem('ai'),
                adminNavItem('prompts'),
                toolNavItem('skills'),
                adminNavItem('plugins'),
                toolNavItem('dreams-admin'),
            ],
        },
        {
            label: tr('admin.workspace'),
            items: [settingsNavItem('features'), adminNavItem('browser'), adminNavItem('sandboxes')],
        },
        {
            label: tr('admin.connections'),
            items: [
                settingsNavItem('providers'),
                toolNavItem('servers'),
                adminNavItem('phones'),
                settingsNavItem('integrations'),
                adminNavItem('messaging'),
                adminNavItem('slack'),
                adminNavItem('telegram'),
                adminNavItem('whatsapp'),
            ],
        },
        {
            label: tr('admin.system'),
            items: [toolNavItem('stats'), adminNavItem('server'), toolNavItem('logs'), adminNavItem('data')],
        },
    ];
}

/** Words people search for that a page's own label doesn't contain. */
const PAGE_KEYWORDS: Record<string, string> = {
    'settings:appearance': 'theme dark light language layout look display 语言 中文',
    'settings:ai': 'agent ralph parallel timeout limits tools',
    'settings:features': 'features pull requests terminal artifacts canvas kusto',
    'settings:providers': 'github azure devops ado credentials token sign in login providers',
    'settings:integrations': 'mcp oauth links onenote editor',
    'admin:agents': 'claude codex copilot provider quota default model',
    'admin:prompts': 'instructions system prompt',
    'admin:voice': 'dictation microphone speech whisper',
    'admin:browser': 'chrome cookies history search engine',
    'admin:sandboxes': 'worktree environment disk',
    'admin:phones': 'ios android iphone mobile pair qr dev tunnel tailscale',
    'admin:messaging': 'microsoft teams messages',
    'admin:server': 'restart version port name data directory',
    'admin:data': 'export import erase delete backup restore',
    'tool:servers': 'remote machines ssh dev tunnel',
    'tool:stats': 'tokens spend usage',
};

/** Pages whose name or keywords match every search term. */
export function findAdminPages(groups: readonly AdminNavGroup[], terms: readonly string[]): AdminNavItem[] {
    if (terms.length === 0) return [];
    return groups.flatMap(group => group.items)
        .filter(item => matchesSettingsTerms(`${item.label} ${PAGE_KEYWORDS[item.key] ?? ''}`, terms));
}

export interface ActiveNavInput {
    isToolEmbedded: boolean;
    activeDashboardTab: DashboardTab;
    activeTab: AdminSubTab;
    settingsSubTab: SettingsSubTab;
}

export interface ActiveNavDerivation {
    activeNavKey: string;
    activeTabLabel: string;
    activeBreadcrumbGroup: string;
    activePageDescription: string;
}

/** Derives the highlighted nav key, breadcrumb group, tab label, and page description. */
export function deriveActiveNav({
    isToolEmbedded,
    activeDashboardTab,
    activeTab,
    settingsSubTab,
}: ActiveNavInput): ActiveNavDerivation {
    const activeNavKey = isToolEmbedded
        ? `tool:${activeDashboardTab}`
        : activeTab === 'settings'
            ? `settings:${settingsSubTab}`
            : `admin:${activeTab}`;
    const activeTabLabel = activeTab === 'settings'
        ? getSettingsSubTabMeta(settingsSubTab).label
        : getAdminTabLabel(activeTab);
    const activeBreadcrumbGroup = buildAdminNavGroups()
        .find(group => group.items.some(item => item.key === activeNavKey))?.label ?? 'General';
    const activePageDescription = activeTab === 'settings'
        ? SETTINGS_SUBTAB_DESCRIPTIONS[settingsSubTab]
        : getAdminTabDescription(activeTab);
    return { activeNavKey, activeTabLabel, activeBreadcrumbGroup, activePageDescription };
}
