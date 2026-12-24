import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Code, ConnectError } from '@connectrpc/connect';
import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { SettingScopeKind, SettingService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSettingService } from '../../../src/server/rpc/setting-service';

describe('SettingService typed keys: repo instructions, integration credentials, approved sites', () => {
    let dataDir: string;
    let repoRoot: string;
    let server: http.Server;
    let client: ReturnType<typeof createCocClient<typeof SettingService>>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-rpc-'));
        repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-repo-'));
        const store = { getWorkspaces: async () => [{ id: 'repo/a', name: 'a', rootPath: repoRoot }] };
        const handle = createRpcHandler(router => registerSettingService(router, {
            dataDir, store: store as never,
            promptSuggestions: { complete: async () => ({ completion: null }), status: async () => ({ model: 'retired-model', error: 'Model "retired-model" is not available.' }) },
            runtimeConfig: { getSnapshot: () => ({ config: {}, sources: {}, revision: 0 }), updateConfig: async () => ({}), defaults: {} } as never,
        }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = createCocClient(SettingService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    const code = (p: Promise<unknown>) => p.then(() => Code.Ok, e => ConnectError.from(e).code);
    const file = (name: string) => path.join(repoRoot, '.github', 'coc', name);

    const v = (json: JsonValue) => fromJson(ValueSchema, json);
    const json = (values: Record<string, Value>) => Object.fromEntries(Object.entries(values).map(([k, x]) => [k, toJson(ValueSchema, x)]));
    const ws = { kind: SettingScopeKind.WORKSPACE, id: 'repo/a' };
    const serverScope = { kind: SettingScopeKind.SERVER };
    const MODES = ['instructions.base', 'instructions.ask', 'instructions.autopilot'];

    it('reads typing-suggestion diagnostics only when named and never persists them', async () => {
        const key = 'promptAutocomplete.status';
        expect(json((await client.getSettings({ scope: serverScope, keys: [key] })).values)).toEqual({
            [key]: { model: 'retired-model', error: 'Model "retired-model" is not available.' },
        });
        expect(json((await client.getSettings({ scope: serverScope })).values)).not.toHaveProperty(key);
        expect(await code(client.updateSettings({ scope: serverScope, values: { [key]: v({}) } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateSettings({ scope: serverScope, removeKeys: [key] }))).toBe(Code.InvalidArgument);
        expect(fs.existsSync(path.join(dataDir, 'preferences.json'))).toBe(false);
    });

    it('reads, writes and deletes the instruction files per mode', async () => {
        expect(json((await client.getSettings({ scope: ws, keys: MODES })).values)).toEqual({});

        const written = await client.updateSettings({ scope: ws, values: { 'instructions.base': v('Be brief.'), 'instructions.ask': v('') } });
        expect(json(written.values)).toMatchObject({ 'instructions.base': 'Be brief.', 'instructions.ask': '' });
        expect(fs.readFileSync(file('instructions.md'), 'utf-8')).toBe('Be brief.');
        expect(fs.readFileSync(file('instructions-ask.md'), 'utf-8')).toBe('');

        // A removed mode deletes its file; the others stay.
        await client.updateSettings({ scope: ws, removeKeys: ['instructions.ask'] });
        expect(json((await client.getSettings({ scope: ws, keys: MODES })).values)).toEqual({ 'instructions.base': 'Be brief.' });
        expect(fs.existsSync(file('instructions-ask.md'))).toBe(false);
        // Deleting a missing file is not an error.
        await client.updateSettings({ scope: ws, removeKeys: ['instructions.autopilot'] });
        // Stored preferences still answer when no key is named.
        await client.updateSettings({ scope: ws, values: { filesViewMode: v('tree'), 'instructions.ask': v('Ask first.') } });
        expect(json((await client.getSettings({ scope: ws })).values)).toEqual({ filesViewMode: 'tree' });
    });

    it('rejects unknown repos, a missing scope id and bad values', async () => {
        expect(await code(client.getSettings({ scope: { ...ws, id: 'nope' }, keys: ['instructions.base'] }))).toBe(Code.NotFound);
        expect(await code(client.getSettings({ scope: { kind: SettingScopeKind.WORKSPACE }, keys: ['instructions.base'] }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateSettings({ scope: ws, values: { 'instructions.base': v(3) } }))).toBe(Code.InvalidArgument);
    });

    it('saves integration credentials without reading secrets back', async () => {
        const keys = ['integrations.adoOrgUrl', 'integrations.tavilyApiKey', 'integrations.hasTavilyApiKey'];
        expect(json((await client.getSettings({ scope: serverScope, keys })).values)).toEqual({ 'integrations.adoOrgUrl': '', 'integrations.hasTavilyApiKey': false });
        await client.updateSettings({ scope: serverScope, values: { 'integrations.tavilyApiKey': v('tvly-secret') } });
        const ado = await client.updateSettings({ scope: serverScope, values: { 'integrations.adoOrgUrl': v(' https://dev.azure.com/org ') } });
        expect(json(ado.values)).toMatchObject({ 'integrations.adoOrgUrl': 'https://dev.azure.com/org' });
        const read = await client.getSettings({ scope: serverScope, keys });
        expect(json(read.values)).toEqual({ 'integrations.adoOrgUrl': 'https://dev.azure.com/org', 'integrations.hasTavilyApiKey': true });
        expect(JSON.stringify(json(read.values))).not.toContain('tvly-secret');
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf-8')).providers).toEqual({
            tavily: { apiKey: 'tvly-secret' }, ado: { orgUrl: 'https://dev.azure.com/org' },
        });
        expect(await code(client.updateSettings({ scope: serverScope, values: { 'integrations.adoOrgUrl': v(' ') } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateSettings({ scope: serverScope, values: { 'integrations.hasTavilyApiKey': v(true) } }))).toBe(Code.InvalidArgument);
        await client.updateSettings({ scope: serverScope, removeKeys: ['integrations.tavilyApiKey'] });
        expect(json((await client.getSettings({ scope: serverScope, keys: ['integrations.hasTavilyApiKey'] })).values)).toEqual({ 'integrations.hasTavilyApiKey': false });
    });

    it('replaces the browser approved sites, normalizing URLs to sites', async () => {
        const read = async () => json((await client.getSettings({ scope: serverScope, keys: ['browser.approvedSites'] })).values)['browser.approvedSites'];
        const defaults = await read();
        expect(Array.isArray(defaults)).toBe(true);
        const saved = await client.updateSettings({ scope: serverScope, values: { 'browser.approvedSites': v(['example.com', 'https://Docs.Example.org/page']) } });
        expect(json(saved.values)['browser.approvedSites']).toEqual(['example.com', 'example.org']);
        expect(await code(client.updateSettings({ scope: serverScope, values: { 'browser.approvedSites': v(['ftp://x.com']) } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateSettings({ scope: serverScope, values: { 'browser.approvedSites': v('x.com') } }))).toBe(Code.InvalidArgument);
        expect(await read()).toEqual(['example.com', 'example.org']);
        await client.updateSettings({ scope: serverScope, removeKeys: ['browser.approvedSites'] });
        expect(await read()).toEqual(defaults);
    });
});
