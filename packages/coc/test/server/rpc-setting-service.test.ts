import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { Code } from '@connectrpc/connect';
import { SettingScopeKind, SettingService, SettingSource, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { CopilotSDKService } from '../../src/agents';
import { ADMIN_SETTING_DEFINITIONS } from '@plusplusoneplusplus/coc-shared/coc';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { loadConfigFile } from '../../src/config';
import { createExecutionServer } from '../../src/server';
import { readPreferences, readRepoPreferences, writePreferences, writeRepoPreferences } from '../../src/server/preferences/repository';
import type { SyncEngine } from '../../src/server/sync/sync-engine';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerSettingService } from '../../src/server/rpc/setting-service';

const v = (json: JsonValue): Value => fromJson(ValueSchema, json);
const json = (values: Record<string, Value>) => Object.fromEntries(Object.entries(values).map(([k, x]) => [k, toJson(ValueSchema, x)]));
const SERVER = { kind: SettingScopeKind.SERVER };
const USER = { kind: SettingScopeKind.USER };
const workspace = (id: string) => ({ kind: SettingScopeKind.WORKSPACE, id });

it('reports file, default and runtime sources through the server with a preloaded config file', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-sources-'));
    const configPath = path.join(dataDir, 'config.yaml');
    fs.writeFileSync(configPath, 'browserControl:\n  enabled: true\nclaude:\n  enabled: false\n');
    const aiService = new CopilotSDKService();
    vi.spyOn(aiService, 'listModels').mockResolvedValue([]);
    vi.spyOn(aiService, 'isAvailable').mockResolvedValue({ available: false });
    let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
    try {
        server = await createExecutionServer({
            port: 0, host: '127.0.0.1', dataDir, configPath, fileConfig: loadConfigFile(configPath), aiService,
        });
        const settings = createCocClient(SettingService, createCocTransport({ baseUrl: server.url }));
        const result = await settings.getSettings({ scope: SERVER, keys: ['browserControl.enabled', 'claude.enabled', 'serve.port', 'parallel'] });
        expect(json(result.values)).toMatchObject({ 'browserControl.enabled': true, 'claude.enabled': false });
        expect(toJson(ValueSchema, result.defaults['browserControl.enabled']!)).toBe(false);
        expect(result.sources['browserControl.enabled']).toBe(SettingSource.FILE);
        expect(result.sources['claude.enabled']).toBe(SettingSource.FILE);
        expect(result.sources['parallel']).toBe(SettingSource.DEFAULT);
        expect(result.sources['serve.host']).toBe(SettingSource.RUNTIME);
        expect(result.sources['serve.port']).toBe(SettingSource.RUNTIME);
    } finally {
        await server?.close();
        aiService.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

it('starts with retired OpenCode routing and lets the Settings client read and save it', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-retired-provider-'));
    const configPath = path.join(dataDir, 'config.yaml');
    fs.writeFileSync(configPath, [
        'opencode:',
        '  enabled: false',
        'features:',
        '  autoAgentProviderRouting: true',
        'agentProviderRouting:',
        '  auto:',
        '    rules:',
        '      - provider: opencode',
        '      - provider: claude',
        '    fallbackProvider: copilot',
    ].join('\n'));
    const service = new CopilotSDKService();
    vi.spyOn(service, 'listModels').mockResolvedValue([]);
    vi.spyOn(service, 'isAvailable').mockResolvedValue({ available: false });
    let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
    try {
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir, configPath, aiService: service });
        const settings = createCocClient(SettingService, createCocTransport({ baseUrl: server.url }));
        const read = await settings.getSettings({ scope: SERVER, keys: ['agentProviderRouting.auto'] });
        const routing = toJson(ValueSchema, read.values['agentProviderRouting.auto']!);
        expect(routing).toMatchObject({ rules: [{ provider: 'claude' }], fallbackProvider: 'copilot' });
        await settings.updateSettings({ scope: SERVER, values: { 'agentProviderRouting.auto': v(routing) } });
        expect(fs.readFileSync(configPath, 'utf8')).not.toContain('provider: opencode');
    } finally {
        await server?.close();
        service.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

describe('Connect RPC: SettingService', () => {
    let tmpDir: string;
    let configPath: string;
    let runtimeConfig: RuntimeConfigService;
    let rpcServer: http.Server;
    let baseUrl: string;
    let syncEngine: { start: ReturnType<typeof vi.fn> };
    let onRepoPreferencesChanged: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-settings-rpc-'));
        configPath = path.join(tmpDir, 'config.yaml');
        runtimeConfig = new RuntimeConfigService({ configPath });
        syncEngine = { start: vi.fn().mockResolvedValue(undefined) };
        onRepoPreferencesChanged = vi.fn();
        const handleRpc = createRpcHandler(router => registerSettingService(router, {
            dataDir: tmpDir,
            runtimeConfig,
            getSyncEngine: id => (id === 'notes' ? syncEngine as unknown as SyncEngine : undefined),
            onRepoPreferencesChanged,
        }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(SettingService, createCocTransport({ baseUrl }));

    describe('SERVER scope', () => {
        it('checks a Claude proxy at its health address without sending a credential', async () => {
        const seen: http.IncomingMessage[] = [];
        let status = 200;
        const proxy = http.createServer((req, res) => { seen.push(req); res.writeHead(status).end('ok'); });
        await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
        const client = createCocClient(SettingService, createCocTransport({ baseUrl }));
        await client.checkClaudeProxy({ baseUrl: `${url}/` });
        expect(seen.map(req => req.url)).toEqual(['/health']);
        expect(seen[0].headers).not.toHaveProperty('authorization');
        status = 404;
        await expect(client.checkClaudeProxy({ baseUrl: url })).rejects.toMatchObject({
            code: Code.FailedPrecondition, rawMessage: expect.stringContaining('HTTP 404'),
        });
        await new Promise(resolve => proxy.close(resolve));
        await expect(client.checkClaudeProxy({ baseUrl: url })).rejects.toMatchObject({ code: Code.Unavailable });
        for (const bad of ['', 'http://192.168.1.2:8080']) {
            await expect(client.checkClaudeProxy({ baseUrl: bad })).rejects.toMatchObject({ code: Code.InvalidArgument });
        }
    });

    it('reads the resolved config, defaults, sources and revision', async () => {
            const all = await client().getSettings({ scope: SERVER });
            expect(Object.keys(all.values)).toEqual(expect.arrayContaining(['serve', 'features']));
            expect(all.revision).toBe(0n);
            expect(toJson(ValueSchema, all.defaults['serve.port']!)).toBe(4000);
            expect(all.sources['serve.port']).toBe(SettingSource.DEFAULT);
            const some = await client().getSettings({ scope: SERVER, keys: ['serve.port', 'no.such.key'] });
            expect(json(some.values)).toEqual({ 'serve.port': 4000 });
        });

        it('writes through the config file, bumps the revision and keeps other keys', async () => {
            await client().updateSettings({ scope: SERVER, values: { parallel: v(3) } });
            const res = await client().updateSettings({ scope: SERVER, values: { 'serve.serverName': v('box'), 'features.mcpServer': v(false) } });
            expect(res.revision).toBe(2n);
            expect(json(res.values)).toMatchObject({ parallel: 3, serve: expect.objectContaining({ serverName: 'box' }), features: expect.objectContaining({ mcpServer: false }) });
            expect(res.sources['serve.serverName']).toBe(SettingSource.FILE);
            expect(fs.readFileSync(configPath, 'utf8')).toContain('serverName: box');
            const read = await client().getSettings({ scope: SERVER, keys: ['parallel', 'serve.serverName'] });
            expect(json(read.values)).toEqual({ parallel: 3, 'serve.serverName': 'box' });
        });

        it('clears a nullable setting with null or remove_keys', async () => {
            await client().updateSettings({ scope: SERVER, values: { 'serve.serverName': v('box'), timeout: v(30) } });
            await client().updateSettings({ scope: SERVER, values: { timeout: v(null) }, removeKeys: ['serve.serverName'] });
            const read = await client().getSettings({ scope: SERVER, keys: ['serve.serverName', 'timeout'] });
            expect(json(read.values)).toEqual({});
        });

        it('resets any setting to its default with remove_keys, nullable or not', async () => {
            await client().updateSettings({ scope: SERVER, values: { 'features.mcpServer': v(false), parallel: v(3) } });
            const res = await client().updateSettings({ scope: SERVER, removeKeys: ['features.mcpServer', 'parallel'] });
            expect(res.sources['features.mcpServer']).toBe(SettingSource.DEFAULT);
            expect(res.sources['parallel']).toBe(SettingSource.DEFAULT);
            const file = fs.readFileSync(configPath, 'utf8');
            expect(file).not.toContain('mcpServer');
            expect(file).not.toMatch(/^parallel:/m);
            await expect(client().updateSettings({ scope: SERVER, removeKeys: ['no.such.key'] })).rejects.toThrow(/not editable/);
        });

        it('reports when a written setting needs a restart', async () => {
            const restart = ADMIN_SETTING_DEFINITIONS.find(d => d.runtime === 'restartRequired' && d.value.kind === 'boolean');
            const live = await client().updateSettings({ scope: SERVER, values: { parallel: v(2) } });
            expect(live.restartRequired).toBe(false);
            if (restart) {
                const res = await client().updateSettings({ scope: SERVER, values: { [restart.key]: v(true) } });
                expect(res.restartRequired).toBe(true);
            }
        });

        it.each<[string, JsonValue]>([
            ['parallel', 0],
            ['timeout', 0],
            ['toolCompactness', 4],
            ['toolCompactness', 1.5],
            ['taskCardDensity', 'roomy'],
            ['chat.followUpSuggestions.count', 6],
            ['features.mcpServer', 'yes'],
            ['serve.serverName', 'x'.repeat(65)],
            ['parallel', null],
        ])('rejects %s = %j without writing', async (key, bad) => {
            await expect(client().updateSettings({ scope: SERVER, values: { [key]: v(bad) } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            expect((await client().getSettings({ scope: SERVER })).revision).toBe(0n);
            expect(fs.existsSync(configPath)).toBe(false);
        });

        it.each<[string, JsonValue]>([
            ['toolCompactness', 0],
            ['toolCompactness', 3],
            ['taskCardDensity', 'dense'],
            ['chat.followUpSuggestions.count', 5],
            ['timeout', null],
        ])('accepts %s = %j', async (key, good) => {
            await expect(client().updateSettings({ scope: SERVER, values: { [key]: v(good) } })).resolves.toBeDefined();
        });

        it('rejects keys that are not editable settings and empty updates', async () => {
            await expect(client().updateSettings({ scope: SERVER, values: { 'no.such.key': v(1) } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateSettings({ scope: SERVER })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });
    });

    describe('USER scope', () => {
        it('reads, merges and removes global preferences without touching repo preferences', async () => {
            expect(json((await client().getSettings({ scope: USER })).values)).toEqual({});
            writeRepoPreferences(tmpDir, 'r', { lastModel: 'gpt-4' });
            await client().updateSettings({ scope: USER, values: { theme: v('dark'), reposSidebarCollapsed: v(true) } });
            const res = await client().updateSettings({ scope: USER, values: { theme: v('light') } });
            expect(json(res.values)).toEqual({ theme: 'light', reposSidebarCollapsed: true });
            const removed = await client().updateSettings({ scope: USER, removeKeys: ['reposSidebarCollapsed'] });
            expect(json(removed.values)).toEqual({ theme: 'light' });
            expect(readPreferences(tmpDir).global).toEqual({ theme: 'light' });
            expect(readRepoPreferences(tmpDir, 'r')).toEqual({ lastModel: 'gpt-4' });
            expect(json((await client().getSettings({ scope: USER, keys: ['theme', 'missing'] })).values)).toEqual({ theme: 'light' });
        });

        it('drops unknown and invalid fields and deep-merges activity filters', async () => {
            await client().updateSettings({ scope: USER, values: { theme: v('dark'), hacker: v(true) } });
            expect(json((await client().getSettings({ scope: USER })).values)).toEqual({ theme: 'dark' });
            writePreferences(tmpDir, { global: { activityFilters: { workspace: 'a', myWorkExcludedTypes: ['chat'] } } });
            const res = await client().updateSettings({ scope: USER, values: { activityFilters: v({ workspace: 'b' }) } });
            expect(json(res.values).activityFilters).toEqual({ workspace: 'b', myWorkExcludedTypes: ['chat'] });
        });

        it('normalizes stale welcome state on read', async () => {
            writePreferences(tmpDir, { global: { hasSeenWelcome: true, onboardingProgress: { dismissed: false, hasCompletedTour: false } } });
            expect(json((await client().getSettings({ scope: USER })).values)).toEqual({
                hasSeenWelcome: true, onboardingProgress: { dismissed: false, hasCompletedTour: true },
            });
        });
    });

    describe('WORKSPACE and PROJECT scope', () => {
        it('keeps each workspace separate and deep-merges nested preferences', async () => {
            await client().updateSettings({ scope: workspace('a'), values: { lastModels: v({ ask: 'gpt-4' }), lastDepth: v('deep') } });
            const res = await client().updateSettings({ scope: workspace('a'), values: { lastModels: v({ task: 'claude' }) } });
            expect(json(res.values)).toEqual({ lastModels: { ask: 'gpt-4', task: 'claude' }, lastDepth: 'deep' });
            expect(json((await client().getSettings({ scope: workspace('b') })).values)).toEqual({});
            await client().updateSettings({ scope: { kind: SettingScopeKind.PROJECT, id: 'group-1' }, values: { lastDepth: v('normal') } });
            expect(readRepoPreferences(tmpDir, 'group-1')).toEqual({ lastDepth: 'normal' });
        });

        it('removes keys and clears with the documented empty values', async () => {
            await client().updateSettings({ scope: workspace('a'), values: { defaultModel: v('gpt-4'), linkedRepoIds: v(['x']), lastDepth: v('deep') } });
            const res = await client().updateSettings({ scope: workspace('a'), values: { defaultModel: v(''), linkedRepoIds: v([]) }, removeKeys: ['lastDepth'] });
            expect(json(res.values)).toEqual({});
        });

        it('applies live effects: sync engine and repo-preference listeners', async () => {
            await client().updateSettings({ scope: workspace('notes'), values: { sync: v({ gitRemote: 'git@example.com:u/notes.git', intervalMinutes: 10 }) } });
            expect(syncEngine.start).toHaveBeenCalledWith('git@example.com:u/notes.git', 10);
            expect(onRepoPreferencesChanged).toHaveBeenCalledWith('notes', expect.objectContaining({ sync: expect.any(Object) }));
            syncEngine.start.mockClear();
            await client().updateSettings({ scope: workspace('notes'), values: { autoPull: v({ enabled: true, intervalMinutes: 15 }) } });
            expect(syncEngine.start).not.toHaveBeenCalled();
            expect(onRepoPreferencesChanged).toHaveBeenLastCalledWith('notes', expect.objectContaining({ autoPull: { enabled: true, intervalMinutes: 15 } }));
        });

        it('requires an id, and has no chat-scoped settings yet', async () => {
            await expect(client().getSettings({ scope: { kind: SettingScopeKind.WORKSPACE } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().getSettings({})).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateSettings({ scope: { kind: SettingScopeKind.CHAT, id: 'c' }, values: { a: v(1) } })).rejects.toMatchObject({ code: Code.Unimplemented });
        });
    });
});
