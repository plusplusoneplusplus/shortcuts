import { describe, expect, it } from 'vitest';
import { catalogCategories, componentGroups, componentSummary, filterCatalog, isGloballyOn, marketplaceSourceLabel, runsCode, SUGGESTED_MARKETPLACES, suggestedMarketplaces, updateLabel, versionLabel } from '../../../../src/react/admin/plugins/pluginsModel';
import type { CatalogEntryView, InstalledPluginView, MarketplaceView, PluginComponentsView } from '../../../../src/react/admin/plugins/pluginsApi';

const none: PluginComponentsView = { skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false };

describe('pluginsModel', () => {
    it('summarizes components with plurals and flags code-running parts', () => {
        expect(componentSummary(none)).toBe('');
        expect(runsCode(none)).toBe(false);
        const c = { ...none, skills: ['a', 'b'], commands: ['x'], mcpServers: ['gh'], hooks: true, bin: true };
        expect(componentSummary(c)).toBe('2 skills · 1 command · 1 MCP server · hooks · programs');
        expect(runsCode(c)).toBe(true);
        expect(runsCode({ ...none, skills: ['a'] })).toBe(false);
        expect(runsCode({ ...none, lspServers: true })).toBe(true);
    });

    it('treats plugins without a global override as on', () => {
        expect(isGloballyOn({ global: {} }, 'a@m')).toBe(true);
        expect(isGloballyOn({ global: { 'a@m': false } }, 'a@m')).toBe(false);
    });

    it('labels marketplace sources as the server reports them', () => {
        expect(marketplaceSourceLabel({ name: 'm', plugins: 0, source: 'o/r#v2' } as MarketplaceView)).toBe('o/r#v2');
    });

    it('shows a version, a short commit, else local, and update targets', () => {
        const p = { version: '1.2.0' } as InstalledPluginView;
        expect(versionLabel(p)).toBe('v1.2.0');
        expect(versionLabel({ ...p, version: 'abcdef1' })).toBe('abcdef1');
        expect(versionLabel({ ...p, version: undefined })).toBe('local');
        expect(updateLabel(p)).toBeNull();
        expect(updateLabel({ ...p, update: { version: '1.3.0' } })).toBe('Update to v1.3.0');
        expect(updateLabel({ ...p, update: { version: '9876543' } })).toBe('Update to 9876543');
        expect(updateLabel({ ...p, update: { version: 'new' } })).toBe('Update to new version');
    });

    it('filters the catalog on name, description, category and marketplace', () => {
        const e = (name: string, extra: Partial<CatalogEntryView> = {}): CatalogEntryView =>
            ({ id: `${name}@m`, name, marketplace: 'm', installed: false, supported: true, ...extra });
        const all = [e('formatter', { description: 'Formats code' }), e('review', { category: 'Quality' }), e('x', { marketplace: 'team' })];
        expect(filterCatalog(all, { query: '  ' })).toHaveLength(3);
        expect(filterCatalog(all, { query: 'FORMAT' }).map(x => x.name)).toEqual(['formatter']);
        expect(filterCatalog(all, { query: 'quality' }).map(x => x.name)).toEqual(['review']);
        expect(filterCatalog(all, { query: 'team' }).map(x => x.name)).toEqual(['x']);
        expect(filterCatalog(all, { marketplace: 'm', category: 'quality' }).map(x => x.name)).toEqual(['review']);
    });

    it('puts name matches first and ignores spaces, dashes and case', () => {
        const e = (name: string, extra: Partial<CatalogEntryView> = {}): CatalogEntryView =>
            ({ id: `${name}@m`, name, marketplace: 'm', installed: false, supported: true, ...extra });
        const all = [e('notes', { description: 'Works with Work IQ' }), e('work-iq'), e('ado', { displayName: 'WorkIQ boards' })];
        expect(filterCatalog(all, { query: 'work iq' }).map(x => x.name)).toEqual(['work-iq', 'ado', 'notes']);
    });

    it('lists categories by size, whatever their case', () => {
        expect(catalogCategories([{ category: 'Testing' }, { category: 'data' }, { category: 'testing' }, {}])).toEqual(['testing', 'data']);
    });

    it('groups what a plugin adds, leaving out empty groups', () => {
        expect(componentGroups(none)).toEqual([]);
        expect(componentGroups({ ...none, skills: ['a'], hooks: true, bin: true })).toEqual([
            { title: 'Skills', names: ['a'] }, { title: 'Also runs', names: ['Hooks', 'Programs'] },
        ]);
    });
});

describe('isOnForChat', () => {
    it('resolves chat over project over global, default on', async () => {
        const { isOnForChat } = await import('../../../../src/react/admin/plugins/pluginsModel');
        const e = { global: { a: false }, projects: { p: { a: true, b: false } }, chats: { c: { b: true } } };
        expect(isOnForChat(e, 'a', {})).toBe(false);
        expect(isOnForChat(e, 'a', { projectId: 'p' })).toBe(true);
        expect(isOnForChat(e, 'b', { projectId: 'p' })).toBe(false);
        expect(isOnForChat(e, 'b', { projectId: 'p', chatId: 'c' })).toBe(true);
        expect(isOnForChat(e, 'z', { projectId: 'p', chatId: 'c' })).toBe(true);
    });
});

describe('isPluginsState', () => {
    it('accepts a well-formed body and rejects anything else', async () => {
        const { isPluginsState } = await import('../../../../src/react/admin/plugins/pluginsModel');
        expect(isPluginsState({ plugins: [], enablement: { global: {}, projects: {}, chats: {} } })).toBe(true);
        expect(isPluginsState({})).toBe(false);
        expect(isPluginsState(null)).toBe(false);
        expect(isPluginsState({ plugins: [] })).toBe(false);
    });
});

describe('suggestedMarketplaces', () => {
    it('leaves out suggestions already added, whatever the URL form or ref', () => {
        const left = suggestedMarketplaces([
            { source: 'https://github.com/Anthropics/claude-plugins-official.git' },
            { source: 'github/copilot-plugins#main' },
        ]).map(s => s.source);
        expect(left).toEqual(['github/awesome-copilot']);
        expect(suggestedMarketplaces([]).map(s => s.source)).toEqual(SUGGESTED_MARKETPLACES.map(s => s.source));
    });
});
