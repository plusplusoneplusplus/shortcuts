import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { Code } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ExtensionKind, ExtensionService, ExtensionSetting } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerExtensionService } from '../../../src/server/rpc/extension-service';
import { PluginService } from '../../../src/server/plugins/plugin-service';
import { fakeGitHub, sha } from './fake-github';
import { createSkillOps } from '../../../src/server/skills/skill-ops';
import { createMockProcessStore } from '../helpers/mock-process-store';

describe('Connect RPC: ExtensionService (plugins and marketplaces)', () => {
    let dataDir: string;
    let server: http.Server;
    let enabled: boolean;
    let rpc: ReturnType<typeof createCocClient<typeof ExtensionService>>;

    beforeEach(async () => {
        enabled = true;
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-extension-rpc-'));
        const github = fakeGitHub({
            'acme/market': {
                token: 't',
                refs: { main: sha(1) },
                commits: { [sha(1)]: {
                    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'team', owner: { name: 'x' }, plugins: [{ name: 'p', source: './p', description: 'Does p' }] }),
                    'p/.claude-plugin/plugin.json': JSON.stringify({ name: 'p', version: '1.0.0' }),
                    'p/skills/s/SKILL.md': 'x',
                } },
            },
        });
        const store = new PluginService(dataDir, { tokenFor: async url => url.endsWith('/acme/market') ? { token: 't', login: 'me' } : {}, fetch: github.fetch });
        const handle = createRpcHandler(router => registerExtensionService(router, { dataDir, isEnabled: () => enabled, store, skills: createSkillOps({ store: createMockProcessStore(), dataDir }) }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        rpc = createCocClient(ExtensionService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('refuses every call while plugins.enabled is off', async () => {
        enabled = false;
        await expect(rpc.listExtensions({})).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringContaining('plugins are turned off') });
        await expect(rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('adds a marketplace, browses, installs, sets scope settings, updates and removes', async () => {
        expect(await rpc.listExtensions({})).toMatchObject({ extensions: [], autoUpdate: false });
        await expect(rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const market = (await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'acme/market' })).extension!;
        expect(market).toMatchObject({ id: 'marketplace:team', kind: ExtensionKind.MARKETPLACE, source: 'acme/market', fetchedWith: 'me', pluginCount: 1, version: sha(1).slice(0, 12) });

        const catalog = (await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], available: true })).extensions;
        expect(catalog.map(x => [x.id, x.installed, x.supported, x.description])).toEqual([['plugin:p@team', false, true, 'Does p']]);

        const installed = (await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' })).extension!;
        expect(installed).toMatchObject({ id: 'plugin:p@team', installed: true, enabled: true, version: '1.0.0', marketplace: 'team', skills: ['s'] });
        await expect(rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'x@nowhere' })).rejects.toMatchObject({ code: Code.NotFound });
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], available: true })).extensions.map(x => x.id)).toEqual(['plugin:p@team']);

        const id = 'plugin:p@team';
        const off = await rpc.updateExtension({ extension: { id, chatSetting: ExtensionSetting.OFF }, updateMask: { paths: ['chat_setting'] }, chatId: 'c1', projectId: 'g1' });
        expect([off.extension?.enabled, off.extension?.chatSetting, off.extension?.projectSetting]).toEqual([false, ExtensionSetting.OFF, ExtensionSetting.UNSPECIFIED]);
        const project = await rpc.updateExtension({ extension: { id, projectSetting: ExtensionSetting.OFF, globalSetting: ExtensionSetting.ON }, updateMask: { paths: ['project_setting', 'global_setting'] }, projectId: 'g1' });
        expect([project.extension?.enabled, project.extension?.projectSetting, project.extension?.globalSetting]).toEqual([false, ExtensionSetting.OFF, ExtensionSetting.ON]);
        expect((await rpc.getExtension({ id, chatId: 'c2' })).extension?.enabled).toBe(true);
        await expect(rpc.updateExtension({ extension: { id }, updateMask: { paths: ['chat_setting'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(rpc.updateExtension({ extension: { id }, updateMask: { paths: ['name'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(rpc.updateExtension({ extension: { id: 'plugin:nope@team' }, updateMask: { paths: ['global_setting'] } })).rejects.toMatchObject({ code: Code.NotFound });

        await rpc.updateExtension({ extension: { autoUpdate: ExtensionSetting.ON }, updateMask: { paths: ['auto_update'] } });
        expect((await rpc.listExtensions({})).autoUpdate).toBe(true);
        const manual = await rpc.updateExtension({ extension: { id: 'marketplace:team', autoUpdate: ExtensionSetting.OFF }, updateMask: { paths: ['auto_update'] } });
        expect(manual.extension?.autoUpdate).toBe(ExtensionSetting.OFF);
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], checkUpdates: true })).extensions.map(x => x.updateVersion)).toEqual(['']);
        expect((await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' })).extension?.version).toBe('1.0.0');
        expect((await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'team' })).extension?.id).toBe('marketplace:team');

        await expect(rpc.deleteExtension({ id: 'marketplace:team' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await rpc.deleteExtension({ id, deleteData: true });
        await rpc.deleteExtension({ id: 'marketplace:team' });
        expect((await rpc.listExtensions({})).extensions).toEqual([]);
        await expect(rpc.getExtension({ id: 'nope' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reports an unreadable private repo with the reason', async () => {
        await expect(rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'acme/secret' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringMatching(/No connected account can read acme\/secret/) });
    });
});
