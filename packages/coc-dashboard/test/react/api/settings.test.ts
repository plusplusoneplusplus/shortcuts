import { describe, expect, it, vi } from 'vitest';

// test/setup.ts replaces this module for component tests; exercise the real one.
vi.unmock('../../../src/react/api/settings');

import {
    getServerConfig,
    getPromptAutocompleteStatus,
    getUserPreferences,
    getWorkspaceSettings,
    patchUserPreferences,
    patchWorkspaceSettings,
    replaceUserPreferences,
    updateServerConfig,
} from '../../../src/react/api/settings';

type Handler = (body: any) => unknown;

/** A client owner whose fetch answers Connect JSON calls by method name. */
function owner(handlers: Record<string, Handler>, baseUrl = 'https://m.test') {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const body = raw ? JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) : {};
        const method = url.split('/').pop()!;
        calls.push({ url, method, body });
        const handler = handlers[method];
        if (!handler) {
            return new Response(JSON.stringify({ code: 'unimplemented', message: `no ${method}` }), { status: 501, headers: { 'Content-Type': 'application/json' } });
        }
        const result = handler(body);
        if (result instanceof Response) {return result;}
        return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    return { client: { options: { baseUrl, apiBasePath: '/api', fetch } } as any, calls, fetch };
}

describe('settings api (SettingService)', () => {
    it('reads suggestion diagnostics from the owning server without changing preferences', async () => {
        const status = { model: 'retired-model', error: 'Model "retired-model" is not available.' };
        const { client, calls } = owner({ GetSettings: () => ({ values: { 'promptAutocomplete.status': status } }) });
        expect(await getPromptAutocompleteStatus(client)).toEqual(status);
        expect(calls[0].body).toEqual({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, keys: ['promptAutocomplete.status'] });
        expect(calls[0].url).toBe('https://m.test/rpc/coc.v1.SettingService/GetSettings');
    });

    it('reads user preferences from the USER scope on the owner\'s server', async () => {
        const { client, calls } = owner({ GetSettings: () => ({ values: { theme: 'dark', dismissedTips: ['a'] } }) });
        expect(await getUserPreferences(client)).toEqual({ theme: 'dark', dismissedTips: ['a'] });
        expect(calls[0].url).toBe('https://m.test/rpc/coc.v1.SettingService/GetSettings');
        expect(calls[0].body).toEqual({ scope: { kind: 'SETTING_SCOPE_KIND_USER' } });
    });

    it('patches user preferences without sending undefined fields', async () => {
        const { client, calls } = owner({ UpdateSettings: body => ({ values: body.values }) });
        expect(await patchUserPreferences({ theme: 'light', skipped: undefined }, client)).toEqual({ theme: 'light' });
        expect(calls[0].body).toEqual({ scope: { kind: 'SETTING_SCOPE_KIND_USER' }, values: { theme: 'light' } });
    });

    it('replaces user preferences by removing keys the new object leaves out', async () => {
        const { client, calls } = owner({
            GetSettings: () => ({ values: { theme: 'dark', pinnedScopes: [] } }),
            UpdateSettings: body => ({ values: body.values }),
        });
        await replaceUserPreferences({ theme: 'light' }, client);
        expect(calls[1].body).toEqual({ scope: { kind: 'SETTING_SCOPE_KIND_USER' }, values: { theme: 'light' }, removeKeys: ['pinnedScopes'] });
    });

    it('reads and patches one workspace\'s preferences', async () => {
        const { client, calls } = owner({
            GetSettings: () => ({ values: { defaultModel: 'm1' } }),
            UpdateSettings: body => ({ values: body.values }),
        });
        expect(await getWorkspaceSettings('ws/1', client)).toEqual({ defaultModel: 'm1' });
        expect(await patchWorkspaceSettings('ws/1', { defaultModel: 'm2' }, client)).toEqual({ defaultModel: 'm2' });
        expect(calls.map(c => c.body.scope)).toEqual([
            { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: 'ws/1' },
            { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: 'ws/1' },
        ]);
    });

    it('builds the server config view from GetSettings and GetServer', async () => {
        const { client, calls } = owner({
            GetSettings: () => ({
                values: { serve: { serverName: 'box' } },
                defaults: { 'serve.serverName': '' },
                sources: { 'serve.serverName': 'SETTING_SOURCE_FILE', model: 'SETTING_SOURCE_RUNTIME' },
                revision: '4',
            }),
            GetServer: () => ({ server: { configFilePath: '/srv/.coc/config.yaml', dataDir: '/srv/.coc' } }),
        });
        expect(await getServerConfig(client)).toEqual({
            resolved: { serve: { serverName: 'box' } },
            defaults: { 'serve.serverName': '' },
            sources: { 'serve.serverName': 'file', model: 'runtime' },
            revision: 4,
            configFilePath: '/srv/.coc/config.yaml',
            dataDir: '/srv/.coc',
        });
        expect(calls.find(c => c.method === 'GetSettings')!.body).toEqual({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' } });
    });

    it('writes server settings, keeping null to clear a nullable setting, and reports restarts', async () => {
        const { client, calls } = owner({ UpdateSettings: () => ({ values: {}, restartRequired: true }) });
        const res = await updateServerConfig({ 'serve.serverName': 'x', model: null, skipped: undefined } as any, client);
        expect(res.restartRequired).toBe(true);
        expect(calls[0].body).toEqual({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'serve.serverName': 'x', model: null } });
    });

    it('surfaces the server\'s message on RPC errors', async () => {
        const { client } = owner({
            UpdateSettings: () => new Response(JSON.stringify({ code: 'invalid_argument', message: 'serve.port: must be a number' }), { status: 400, headers: { 'Content-Type': 'application/json' } }),
        });
        await expect(updateServerConfig({ 'serve.port': 'nope' } as any, client)).rejects.toThrow('serve.port: must be a number');
    });
});
