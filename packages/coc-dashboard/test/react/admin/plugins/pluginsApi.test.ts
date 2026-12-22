import { describe, expect, it, vi } from 'vitest';
vi.unmock('../../../../src/react/api/rpc');
import type { CocClient } from '../../../../src/react/api/coc-client';
import { isPluginsOff, pluginsApi } from '../../../../src/react/admin/plugins/pluginsApi';
import { Code, ConnectError } from '@connectrpc/connect';

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call: number) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};
const client = (fetchMock: ReturnType<typeof vi.fn>) => ({ options: { baseUrl: 'https://remote.test', apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

const fmt = {
    id: 'plugin:fmt@tools', kind: 'EXTENSION_KIND_PLUGIN', name: 'fmt', marketplace: 'tools', version: '1.0.0', installed: true, supported: true,
    providers: ['claude'], skills: ['fmt'], mcpServers: ['gh'], hooks: true, programs: true,
    globalSetting: 'EXTENSION_SETTING_OFF', projectSetting: 'EXTENSION_SETTING_ON', chatSetting: 'EXTENSION_SETTING_OFF',
    updateVersion: '1.1.0', updateNeedsConfirm: true,
};
const tools = { id: 'marketplace:tools', kind: 'EXTENSION_KIND_MARKETPLACE', name: 'tools', source: 'acme/plugins', pluginCount: 2, fetchedWith: 'me', autoUpdate: 'EXTENSION_SETTING_OFF', updatedAt: '2026-12-13T00:00:00Z' };

describe('pluginsApi over ExtensionService', () => {
    it('rejects once when the client cannot initialize', async () => {
        const api = pluginsApi({} as Pick<CocClient, 'options'>);
        await expect(api.list()).rejects.toThrow();
    });

    it('lists plugins and marketplaces for a chat in the page shapes, on the client server', async () => {
        const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
            const raw = init.body;
            const body = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array));
            return ok(body.kinds?.[0] === 'EXTENSION_KIND_MARKETPLACE' ? { extensions: [tools] } : { extensions: [fmt], autoUpdate: true });
        });
        const state = await pluginsApi(client(fetchMock)).list({ projectId: 'p1', chatId: 'c1' });
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ExtensionService/ListExtensions');
        expect(bodyOf(fetchMock, 0)).toEqual({ kinds: ['EXTENSION_KIND_PLUGIN'], projectId: 'p1', chatId: 'c1' });
        expect(state).toEqual({
            plugins: [{
                id: 'fmt@tools', name: 'fmt', marketplace: 'tools', version: '1.0.0', providers: ['claude'],
                components: { skills: ['fmt'], agents: [], commands: [], mcpServers: ['gh'], hooks: true, lspServers: false, bin: true },
                update: { version: '1.1.0', needsConfirm: true },
            }],
            marketplaces: [{ name: 'tools', source: 'acme/plugins', plugins: 2, fetchedWith: 'me', autoUpdate: false, fetchedAt: '2026-12-13T00:00:00.000Z' }],
            enablement: { global: { 'fmt@tools': false }, projects: { p1: { 'fmt@tools': true } }, chats: { c1: { 'fmt@tools': false } } },
            settings: { autoUpdate: true },
        });
    });

    it('sets and clears scope settings with one mask path', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => ok({ extension: fmt }));
        const api = pluginsApi(client(fetchMock));
        await api.setEnabled('fmt@tools', 'chat', true, 'c1', 'sandbox-test');
        await api.setEnabled('fmt@tools', 'global', null);
        await api.setAutoUpdate(false);
        expect(bodyOf(fetchMock, 0)).toMatchObject({ extension: { id: 'plugin:fmt@tools', chatSetting: 'EXTENSION_SETTING_ON' }, updateMask: 'chatSetting', chatId: 'c1', projectId: 'sandbox-test' });
        expect(bodyOf(fetchMock, 1)).toMatchObject({ extension: { id: 'plugin:fmt@tools' }, updateMask: 'globalSetting' });
        expect(bodyOf(fetchMock, 1).extension.globalSetting).toBeUndefined();
        expect(bodyOf(fetchMock, 2)).toEqual({ extension: { autoUpdate: 'EXTENSION_SETTING_OFF' }, updateMask: 'autoUpdate' });
    });

    it('installs, updates, refreshes and removes through Install and Delete', async () => {
        const fetchMock = vi.fn().mockImplementation(async (url: string) => ok(String(url).endsWith('/DeleteExtension') ? {} : { extension: fmt }));
        const api = pluginsApi(client(fetchMock));
        await api.install('fmt@tools');
        await api.update('fmt@tools');
        await api.refreshMarketplace('tools');
        await api.removeMarketplace('tools', true);
        await api.remove('fmt@tools');
        expect(fetchMock.mock.calls.map((c, i) => [String(c[0]).split('/').pop(), bodyOf(fetchMock, i)])).toEqual([
            ['InstallExtension', { kind: 'EXTENSION_KIND_PLUGIN', source: 'fmt@tools' }],
            ['InstallExtension', { kind: 'EXTENSION_KIND_PLUGIN', source: 'fmt@tools' }],
            ['InstallExtension', { kind: 'EXTENSION_KIND_MARKETPLACE', source: 'tools' }],
            ['DeleteExtension', { id: 'marketplace:tools', force: true }],
            ['DeleteExtension', { id: 'plugin:fmt@tools' }],
        ]);
    });

    it('reads what a catalog plugin adds, dropping links that are not https', async () => {
        const entry = { ...fmt, installed: false, displayName: 'Formatter', author: 'Acme', homepage: 'javascript:alert(1)' };
        const fetchMock = vi.fn().mockImplementation(async () => ok({ extension: entry }));
        const details = await pluginsApi(client(fetchMock)).details('fmt@tools');
        expect(String(fetchMock.mock.calls[0][0])).toContain('/GetExtension');
        expect(bodyOf(fetchMock, 0)).toEqual({ id: 'plugin:fmt@tools' });
        expect(details).toMatchObject({ id: 'fmt@tools', displayName: 'Formatter', author: 'Acme', installed: false, components: { skills: ['fmt'], hooks: true } });
        expect(details.homepage).toBeUndefined();
    });

    it("sets one marketplace's own auto-update", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => ok({ extension: tools }));
        await pluginsApi(client(fetchMock)).setMarketplaceAutoUpdate('tools', true);
        expect(bodyOf(fetchMock, 0)).toEqual({ extension: { id: 'marketplace:tools', autoUpdate: 'EXTENSION_SETTING_ON' }, updateMask: 'autoUpdate' });
    });

    it('tells "plugins off" and old servers apart from other errors', () => {
        expect(isPluginsOff(new ConnectError('plugins are turned off (plugins.enabled)', Code.FailedPrecondition))).toBe(true);
        expect(isPluginsOff(new ConnectError('HTTP 404', Code.Unimplemented))).toBe(true);
        expect(isPluginsOff(new ConnectError('No connected account', Code.FailedPrecondition))).toBe(false);
    });
});
