/**
 * Unit tests for the pure `adminNavigation` policy module extracted from
 * `AdminPanel`. Covers settings sub-tab hash parsing, sidebar nav group
 * construction across serversEnabled inputs, and the
 * active-nav derivation (highlight key, breadcrumb group, page description).
 */
import { describe, it, expect } from 'vitest';
import {
    DEFAULT_SETTINGS_SUBTAB,
    buildAdminNavGroups,
    deriveActiveNav,
    findAdminPages,
    getAdminTabLabel,
    getAdminTabIcon,
    getSettingsSubTabMeta,
    parseSettingsSubTabFromHash,
    SETTINGS_SUBTABS,
    SETTINGS_SUBTAB_DESCRIPTIONS,
} from '../../src/react/admin/adminNavigation';

describe('parseSettingsSubTabFromHash', () => {
    it('returns null for non-settings hashes', () => {
        expect(parseSettingsSubTabFromHash('#admin/server')).toBeNull();
        expect(parseSettingsSubTabFromHash('#skills')).toBeNull();
    });

    it('defaults to the first sub-tab for a bare settings hash', () => {
        expect(parseSettingsSubTabFromHash('#admin/settings')).toBe(DEFAULT_SETTINGS_SUBTAB);
    });

    it('parses a valid explicit sub-tab', () => {
        expect(parseSettingsSubTabFromHash('#admin/settings/appearance')).toBe('appearance');
    });

    it('returns null for an unknown sub-tab', () => {
        expect(parseSettingsSubTabFromHash('#admin/settings/nope')).toBeNull();
        // The Sentinel tab is retired.
        expect(parseSettingsSubTabFromHash('#admin/settings/sentinel')).toBeNull();
        // Each page folds its own advanced settings now.
        expect(parseSettingsSubTabFromHash('#admin/settings/advanced')).toBeNull();
    });

    // Chat Style lives as a card inside the Chat tab; its old sub-tab id is gone.
    it('no longer accepts a chat-style sub-tab', () => {
        expect(parseSettingsSubTabFromHash('#admin/settings/chat-style')).toBeNull();
        expect(parseSettingsSubTabFromHash('#admin/settings/chat')).toBe('chat');
    });
});

describe('Chat sub-tab registration', () => {
    it('has exactly one chat-related settings tab that covers chat style', () => {
        expect(SETTINGS_SUBTABS.filter(t => /chat/i.test(t.id) || /chat/i.test(t.label))).toEqual([
            { id: 'chat', label: 'Chat', icon: '◌' },
        ]);
        expect(SETTINGS_SUBTAB_DESCRIPTIONS.chat).toMatch(/writing style/i);
        expect(getSettingsSubTabMeta('chat').label).toBe('Chat');
    });

    it('lists the settings pages in sidebar order', () => {
        expect(SETTINGS_SUBTABS.map(t => t.id)).toEqual([
            'appearance', 'chat', 'ai', 'features', 'providers', 'integrations',
        ]);
    });
});

describe('removed Editors sub-tab', () => {
    it('is no longer listed and its old deep link is not a settings tab', () => {
        expect(SETTINGS_SUBTABS.map(t => t.id)).not.toContain('editors');
        expect(parseSettingsSubTabFromHash('#admin/settings/editors')).toBeNull();
    });
});

describe('getAdminTabLabel / getAdminTabIcon', () => {
    it('labels agents "AI providers" and messaging "Teams"', () => {
        expect(getAdminTabLabel('agents')).toBe('AI providers');
        expect(getAdminTabIcon('agents')).toBe('◉');
        expect(getAdminTabLabel('messaging')).toBe('Teams');
        expect(getAdminTabLabel('server')).toBe('Server');
    });
});

describe('buildAdminNavGroups', () => {
    const shape = (serversEnabled: boolean) =>
        Object.fromEntries(buildAdminNavGroups({ serversEnabled }).map(g => [g.label, g.items.map(i => i.label)]));

    it('lists every page as one row under a plain-language group', () => {
        expect(shape(true)).toEqual({
            General: ['Appearance', 'Chat', 'Voice'],
            AI: ['AI providers', 'Models', 'AI behavior', 'System prompts', 'Skills', 'Plugins', 'Dreams'],
            Workspace: ['Code & tools', 'Browser', 'Sandboxes'],
            Connections: ['Accounts', 'Servers', 'Phones', 'Integrations', 'Teams', 'WhatsApp'],
            System: ['Usage & costs', 'Server', 'Logs', 'Backup & reset'],
        });
    });

    it('hides only the Servers row when servers are off', () => {
        expect(shape(false)).toEqual({
            ...shape(true),
            Connections: ['Accounts', 'Phones', 'Integrations', 'Teams', 'WhatsApp'],
        });
    });

    it('gives every row a unique key and reaches every settings page', () => {
        const items = buildAdminNavGroups({ serversEnabled: true }).flatMap(g => g.items);
        expect(new Set(items.map(i => i.key)).size).toBe(items.length);
        for (const { id } of SETTINGS_SUBTABS) {
            expect(items.find(i => i.key === `settings:${id}`)).toMatchObject({
                testId: `settings-subtab-${id}`, action: { kind: 'settings', subTab: id },
            });
        }
        expect(items.find(i => i.key === 'admin:browser')).toMatchObject({
            icon: '◎', testId: 'admin-tab-browser', action: { kind: 'admin', tab: 'browser' },
        });
    });
});

describe('findAdminPages', () => {
    const groups = buildAdminNavGroups({ serversEnabled: true });
    const find = (...terms: string[]) => findAdminPages(groups, terms).map(i => i.label);

    it('finds a page by its label or by common words for it', () => {
        expect(find('github')).toEqual(['Accounts']);
        expect(find('iphone')).toEqual(['Phones']);
        expect(find('restart')).toEqual(['Server']);
        expect(find('backup')).toEqual(['Backup & reset']);
    });

    it('needs every term to match, and returns nothing without terms', () => {
        expect(find('pull', 'requests')).toEqual(['Code & tools']);
        expect(find('github', 'iphone')).toEqual([]);
        expect(find()).toEqual([]);
    });
});

describe('deriveActiveNav', () => {
    it.each([
        ['whatsapp', 'WhatsApp', 'Connections'],
        ['browser', 'Browser', 'Workspace'],
        ['phones', 'Phones', 'Connections'],
        ['data', 'Backup & reset', 'System'],
    ] as const)('admin page %s highlights its own row', (tab, label, group) => {
        const d = deriveActiveNav({
            isToolEmbedded: false, activeDashboardTab: 'admin', activeTab: tab, settingsSubTab: 'ai',
        });
        expect(d).toMatchObject({ activeNavKey: `admin:${tab}`, activeTabLabel: label, activeBreadcrumbGroup: group });
        expect(d.activePageDescription).not.toBe('');
    });

    it.each([
        ['chat', 'Chat', 'General'],
        ['ai', 'AI behavior', 'AI'],
        ['features', 'Code & tools', 'Workspace'],
        ['providers', 'Accounts', 'Connections'],
    ] as const)('settings page %s highlights its own row', (subTab, label, group) => {
        const d = deriveActiveNav({
            isToolEmbedded: false, activeDashboardTab: 'admin', activeTab: 'settings', settingsSubTab: subTab,
        });
        expect(d).toMatchObject({ activeNavKey: `settings:${subTab}`, activeTabLabel: label, activeBreadcrumbGroup: group });
    });

    it('embedded tool routes highlight the tool key and use the tool group', () => {
        const d = deriveActiveNav({
            isToolEmbedded: true, activeDashboardTab: 'logs', activeTab: 'settings', settingsSubTab: 'ai',
        });
        expect(d).toMatchObject({ activeNavKey: 'tool:logs', activeBreadcrumbGroup: 'System' });
    });
});
