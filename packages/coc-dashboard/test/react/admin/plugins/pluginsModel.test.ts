import { describe, expect, it } from 'vitest';
import { componentSummary, filterCatalog, isGloballyOn, marketplaceSourceLabel, runsCode, updateLabel, versionLabel } from '../../../../src/react/admin/plugins/pluginsModel';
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

    it('labels marketplace sources, omitting github.com', () => {
        const base = { name: 'm', fetchedAt: '', plugins: 0 } as Omit<MarketplaceView, 'source'>;
        expect(marketplaceSourceLabel({ ...base, source: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r' } })).toBe('o/r');
        expect(marketplaceSourceLabel({ ...base, source: { kind: 'github', host: 'ghe.example', owner: 'o', repo: 'r', ref: 'v2' } })).toBe('ghe.example/o/r#v2');
        expect(marketplaceSourceLabel({ ...base, source: { kind: 'local', path: '/m' } })).toBe('/m');
    });

    it('shows a version, else a short sha, else local, and update targets', () => {
        const p = { version: '1.2.0', source: { kind: 'github', sha: 'abcdef1234' } } as InstalledPluginView;
        expect(versionLabel(p)).toBe('v1.2.0');
        expect(versionLabel({ ...p, version: undefined })).toBe('abcdef1');
        expect(versionLabel({ ...p, version: undefined, source: { kind: 'local' } })).toBe('local');
        expect(updateLabel(p)).toBeNull();
        expect(updateLabel({ ...p, update: { version: '1.3.0' } })).toBe('Update to v1.3.0');
        expect(updateLabel({ ...p, update: { sha: '9876543210' } })).toBe('Update to 9876543');
    });

    it('filters the catalog on name, description, category and marketplace', () => {
        const e = (name: string, extra: Partial<CatalogEntryView> = {}): CatalogEntryView =>
            ({ id: `${name}@m`, name, marketplace: 'm', installed: false, supported: true, ...extra });
        const all = [e('formatter', { description: 'Formats code' }), e('review', { category: 'Quality' }), e('x', { marketplace: 'team' })];
        expect(filterCatalog(all, '  ')).toHaveLength(3);
        expect(filterCatalog(all, 'FORMAT').map(x => x.name)).toEqual(['formatter']);
        expect(filterCatalog(all, 'quality').map(x => x.name)).toEqual(['review']);
        expect(filterCatalog(all, 'team').map(x => x.name)).toEqual(['x']);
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
