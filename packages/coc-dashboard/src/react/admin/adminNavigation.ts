/**
 * adminNavigation — pure navigation policy for the admin shell.
 *
 * Owns settings sub-tab parsing, tab labels/icons/descriptions, sidebar nav group construction, active-key
 * derivation, breadcrumb group, page description, and mobile <select> option shaping. Everything here is a pure
 * function of its inputs — `serversEnabled` is passed in explicitly rather than read from module-level globals — so
 * the routing policy can be unit-tested without mounting `AdminPanel`.
 */
import type { AdminSubTab, DashboardTab } from '../types/dashboard';
import { matchesSettingsTerms } from './adminSettingsSearch';

// ── Settings sub-tabs ───────────────────────────────────────────────────────
// Pages whose content is plain settings cards. Each is its own sidebar row and
// maps to `#admin/settings/<id>`, so refreshes land on the same page.
export type SettingsSubTab = 'appearance' | 'chat' | 'ai' | 'features' | 'providers' | 'integrations';

export const SETTINGS_SUBTABS: { id: SettingsSubTab; label: string; icon: string }[] = [
    { id: 'appearance', label: 'Appearance', icon: '◐' },
    { id: 'chat', label: 'Chat', icon: '◌' },
    { id: 'ai', label: 'AI behavior', icon: '✦' },
    { id: 'features', label: 'Code & tools', icon: '◫' },
    { id: 'providers', label: 'Accounts', icon: '◇' },
    { id: 'integrations', label: 'Integrations', icon: '⇄' },
];
export const DEFAULT_SETTINGS_SUBTAB: SettingsSubTab = 'appearance';
export const VALID_SETTINGS_SUBTABS = new Set<SettingsSubTab>(SETTINGS_SUBTABS.map(t => t.id));
export const SETTINGS_SUBTAB_DESCRIPTIONS: Record<SettingsSubTab, string> = {
    appearance: 'Theme, layout, and how chats, files and diffs are shown.',
    chat: 'Suggestions, writing style, retries, and project thread results.',
    ai: 'Work modes, safety checks, and limits for AI tasks.',
    features: 'Pull requests, terminal, artifacts, and data tools.',
    providers: 'GitHub and Azure DevOps accounts used for repos and pull requests.',
    integrations: 'Open links in desktop apps, and connect MCP servers and clients.',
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
    settings: 'Settings',
    providers: 'Accounts',
    data: 'Backup & reset',
    server: 'Server',
    phones: 'Phones',
    prompts: 'System prompts',
    agents: 'AI providers',
    models: 'Models',
    messaging: 'Teams',
    whatsapp: 'WhatsApp',
    browser: 'Browser',
    sandboxes: 'Sandboxes',
    voice: 'Voice',
    plugins: 'Plugins',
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
    whatsapp: '☏',
    browser: '◎',
    sandboxes: '⧉',
    voice: '🎙',
    plugins: '⧈',
};
const BASE_TAB_DESCRIPTIONS: Record<AdminSubTab, string> = {
    settings: '',
    providers: '',
    data: 'Export or import your data, or erase it.',
    server: 'Inspect the running CoC process, change its display name, or restart it.',
    phones: 'Pair the CoC phone apps with this server and manage paired phones.',
    prompts: 'Add instructions to every chat, and read the built-in prompts.',
    agents: '',
    models: 'Which models each provider offers in chats, and the model behind each effort level.',
    messaging: 'Connect a Teams channel to CoC workspaces and manage Teams features.',
    whatsapp: 'Receive commands and chat messages in a selected WhatsApp group.',
    browser: 'Desktop browser engines, sign-ins and history, plus AI browser features.',
    sandboxes: 'Where sandboxes and Git worktrees are made, and hosting sandboxes for other CoC servers.',
    voice: 'Dictate into the chat composer. Download a speech model with one click; audio is transcribed on this machine.',
    plugins: 'Claude Code and Copilot plugins from GitHub marketplaces, including private repos through your connected accounts.',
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
    { id: 'skills-toggle', tab: 'skills', label: 'Skills', icon: '⚡', description: 'Install, configure, and inspect agent skills surfaced to the assistant.' },
    { id: 'dreams-admin-toggle', tab: 'dreams-admin', label: 'Dreams', icon: '☾', description: 'Enable Dreams, tune the idle-reflection schedule and defaults, and watch provider activity.' },
    { id: 'logs-toggle', tab: 'logs', label: 'Logs', icon: '📋', description: 'Live and historical server logs streamed via SSE.' },
    { id: 'stats-toggle', tab: 'stats', label: 'Usage & costs', icon: '📊', description: 'Aggregated usage statistics for chats, tokens, costs, and processes.' },
    { id: 'servers-toggle', tab: 'servers', label: 'Servers', icon: '🖥', description: 'Browse running CoC server instances and their health.' },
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
        throw new Error(`Unknown admin tool tab: ${tab}`);
    }
    return {
        key: `tool:${tab}`,
        label: item.label,
        icon: item.icon,
        testId: item.id,
        action: { kind: 'tool', tab },
    };
}

export interface AdminNavContext {
    serversEnabled: boolean;
}

/**
 * Builds the sidebar nav groups for the given runtime context. Every page is one row; there is no second level. The
 * Browser row always shows: its server-backed browser features apply everywhere, and its desktop-only preferences
 * render an availability state outside the desktop shell.
 */
export function buildAdminNavGroups({ serversEnabled }: AdminNavContext): AdminNavGroup[] {
    return [
        {
            label: 'General',
            items: [settingsNavItem('appearance'), settingsNavItem('chat'), adminNavItem('voice')],
        },
        {
            label: 'AI',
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
            label: 'Workspace',
            items: [settingsNavItem('features'), adminNavItem('browser'), adminNavItem('sandboxes')],
        },
        {
            label: 'Connections',
            items: [
                settingsNavItem('providers'),
                ...(serversEnabled ? [toolNavItem('servers')] : []),
                adminNavItem('phones'),
                settingsNavItem('integrations'),
                adminNavItem('messaging'),
                adminNavItem('whatsapp'),
            ],
        },
        {
            label: 'System',
            items: [toolNavItem('stats'), adminNavItem('server'), toolNavItem('logs'), adminNavItem('data')],
        },
    ];
}

/** Words people search for that a page's own label doesn't contain. */
const PAGE_KEYWORDS: Record<string, string> = {
    'settings:appearance': 'theme dark light layout look display',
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
    const activeBreadcrumbGroup = buildAdminNavGroups({ serversEnabled: true })
        .find(group => group.items.some(item => item.key === activeNavKey))?.label ?? 'General';
    const activePageDescription = activeTab === 'settings'
        ? SETTINGS_SUBTAB_DESCRIPTIONS[settingsSubTab]
        : getAdminTabDescription(activeTab);
    return { activeNavKey, activeTabLabel, activeBreadcrumbGroup, activePageDescription };
}
