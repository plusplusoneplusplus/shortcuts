import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { Code } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ExtensionKind, ExtensionService, ExtensionSetting, SkillOrigin } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerExtensionService } from '../../../src/server/rpc/extension-service';
import { PluginService } from '../../../src/server/plugins/plugin-service';
import { fakeGitHub, sha } from './fake-github';
import { createSkillOps } from '../../../src/server/skills/skill-ops';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { enabledSandboxPlugins, saveSandboxPluginSnapshot } from '../../../src/server/sandboxes/sandbox-plugins';
import { resetPluginServicesForTests } from '../../../src/server/plugins';

const unavailableSkill = vi.hoisted(() => ({
    dir: '', error: '', reads: 0, finish: undefined as (() => void) | undefined,
}));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...actual,
        readSkillDirectory: (dir: string, name: string) => {
            if (dir !== unavailableSkill.dir) return actual.readSkillDirectory(dir, name);
            unavailableSkill.reads++;
            if (unavailableSkill.error === 'timeout') {
                return new Promise<null>(resolve => { unavailableSkill.finish = () => resolve(null); });
            }
            return Promise.resolve({ name, readError: unavailableSkill.error, references: [], scripts: [] });
        },
    };
});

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
        const workspaceStore = createMockProcessStore({ initialWorkspaces: [{ id: 'p', name: 'Project', rootPath: path.join(dataDir, 'repo') }] });
        const skills = createSkillOps({ store: workspaceStore, dataDir, config: {
            loadConfigFile: () => ({ skills: { autoDetectDefaultFolders: false, globalExtraFolders: [path.join(dataDir, 'extra')] } }),
            writeConfigFile: () => {},
            getConfigFilePath: () => path.join(dataDir, 'config.yaml'),
        } });
        const handle = createRpcHandler(router => registerExtensionService(router, { dataDir, isEnabled: () => enabled, store, skills }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        rpc = createCocClient(ExtensionService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        unavailableSkill.finish?.();
        unavailableSkill.finish = undefined;
        unavailableSkill.dir = '';
        unavailableSkill.error = '';
        unavailableSkill.reads = 0;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        resetPluginServicesForTests();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('shows forwarded plugins and applies sandbox chat overrides without changing host plugins', async () => {
        const projectId = 'sandbox-test';
        await saveSandboxPluginSnapshot(dataDir, projectId, {
            globalEnabled: true, globalDisabledSkills: [], globalSkills: [],
            plugins: [{ id: 'remote@team', source: { kind: 'files', files: [
                { path: '.claude-plugin/plugin.json', content: Buffer.from('{"name":"remote"}').toString('base64') },
                { path: 'skills/a/SKILL.md', content: Buffer.from('a').toString('base64') },
            ] } }],
        });
        const request = { kinds: [ExtensionKind.PLUGIN], projectId, chatId: 'c' };
        expect((await rpc.listExtensions(request)).extensions.map(x => x.id)).toEqual(['plugin:global@coc', 'plugin:remote@team']);
        await rpc.updateExtension({
            extension: { id: 'plugin:remote@team', chatSetting: ExtensionSetting.OFF },
            updateMask: { paths: ['chat_setting'] }, projectId, chatId: 'c',
        });
        await rpc.updateExtension({
            extension: { id: 'plugin:global@coc', chatSetting: ExtensionSetting.OFF },
            updateMask: { paths: ['chat_setting'] }, projectId, chatId: 'c',
        });
        expect(await enabledSandboxPlugins(dataDir, projectId, 'c')).toMatchObject({ globalEnabled: false, plugins: [] });
        expect((await enabledSandboxPlugins(dataDir, projectId, 'other'))?.plugins).toHaveLength(1);
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN] })).extensions.map(x => x.id)).toEqual(['plugin:global@coc']);
        await expect(rpc.updateExtension({
            extension: { id: 'plugin:remote@team', globalSetting: ExtensionSetting.OFF },
            updateMask: { paths: ['global_setting'] }, projectId,
        })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('refuses every call while plugins.enabled is off', async () => {
        enabled = false;
        await expect(rpc.listExtensions({})).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringContaining('plugins are turned off') });
        await expect(rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('exposes Global with scoped enablement and no removal', async () => {
        const id = 'plugin:global@coc';
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN] })).extensions[0]).toMatchObject({
            id, name: 'Global', installed: true, enabled: true, providers: ['claude', 'copilot', 'codex'],
        });
        await rpc.updateExtension({ extension: { id, projectSetting: ExtensionSetting.OFF }, updateMask: { paths: ['project_setting'] }, projectId: 'p' });
        expect((await rpc.getExtension({ id, projectId: 'p' })).extension?.enabled).toBe(false);
        expect((await rpc.getExtension({ id, projectId: 'other' })).extension?.enabled).toBe(true);
        const chat = await rpc.updateExtension({ extension: { id, chatSetting: ExtensionSetting.ON }, updateMask: { paths: ['chat_setting'] }, projectId: 'p', chatId: 'c' });
        expect(chat.extension?.enabled).toBe(true);
        await expect(rpc.deleteExtension({ id })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('reports the source that shadows a Global skill for a project', async () => {
        const projectSkills = path.join(dataDir, 'repo', '.github', 'skills');
        const globalSkills = path.join(dataDir, 'skills');
        for (const root of [projectSkills, globalSkills]) {
            fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
            fs.writeFileSync(path.join(root, 'shared', 'SKILL.md'), '---\nname: shared\ndescription: Shared skill\n---\nInstructions');
        }
        const request = { kinds: [ExtensionKind.SKILL], repoId: 'p', skillConflicts: true };
        expect((await rpc.listExtensions(request)).skillConflicts).toEqual([
            expect.objectContaining({ name: 'shared', source: globalSkills, shadowedBy: projectSkills }),
        ]);
        await rpc.updateExtension({ extension: { id: 'plugin:global@coc', projectSetting: ExtensionSetting.OFF }, updateMask: { paths: ['project_setting'] }, projectId: 'p' });
        expect((await rpc.listExtensions(request)).skillConflicts).toEqual([]);
    });

    it('lists bundled and extra Global skills without treating them as removable installs', async () => {
        const extra = path.join(dataDir, 'extra');
        fs.mkdirSync(path.join(extra, 'shared'), { recursive: true });
        fs.writeFileSync(path.join(extra, 'shared', 'SKILL.md'), '---\nname: shared\ndescription: Shared skill\n---\nInstructions');
        const request = { kinds: [ExtensionKind.SKILL], globalSkillSources: true };
        const skills = (await rpc.listExtensions(request)).extensions;
        expect(skills.find(s => s.name === 'shared')).toMatchObject({ installed: true, path: extra });
        expect(skills.some(s => s.origin === SkillOrigin.BUNDLED)).toBe(true);
        expect((await rpc.getExtension({ id: 'skill:shared' })).extension?.body).toContain('Instructions');
        await expect(rpc.deleteExtension({ id: 'skill:shared' })).rejects.toMatchObject({ code: Code.NotFound });
        fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ globalDisabledSkills: ['shared'] }));
        const disabled = (await rpc.listExtensions(request)).extensions.find(s => s.name === 'shared');
        expect(disabled).toMatchObject({ installed: true, enabled: false, globalSetting: ExtensionSetting.OFF, path: extra });
        expect((await rpc.getExtension({ id: 'skill:shared' })).extension?.body).toContain('Instructions');
    });

    it.each(['EIO', 'ETIMEDOUT', 'dataless placeholder', 'timeout'])('lists an unavailable extra skill with its folder (%s)', async error => {
        const extra = path.join(dataDir, 'extra');
        const skill = path.join(extra, 'offline');
        fs.mkdirSync(skill, { recursive: true });
        fs.writeFileSync(path.join(skill, 'SKILL.md'), 'local fixture');
        unavailableSkill.dir = skill;
        unavailableSkill.error = error;
        const request = { kinds: [ExtensionKind.SKILL], globalSkillSources: true };
        const result = await rpc.listExtensions(request);
        expect(result.extensions.find(s => s.name === 'offline')).toMatchObject({
            origin: SkillOrigin.GLOBAL_EXTRA_FOLDER, path: extra, enabled: true, installed: true,
            skillReadError: error === 'timeout' ? 'ETIMEDOUT' : error,
        });
        expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8')).toBe('local fixture');
        expect(fs.existsSync(path.join(dataDir, 'preferences.json'))).toBe(false);
        if (error === 'timeout') {
            await rpc.listExtensions(request);
            expect(unavailableSkill.reads).toBe(1);
        }
    });

    it('reports the containing folder when an extra source is itself a skill', async () => {
        const skill = path.join(dataDir, 'extra');
        fs.mkdirSync(skill, { recursive: true });
        fs.writeFileSync(path.join(skill, 'SKILL.md'), 'fixture');
        unavailableSkill.dir = skill;
        unavailableSkill.error = 'EIO';
        const result = await rpc.listExtensions({ kinds: [ExtensionKind.SKILL], globalSkillSources: true });
        expect(result.extensions.find(s => s.name === 'extra')).toMatchObject({
            origin: SkillOrigin.GLOBAL_EXTRA_FOLDER, path: dataDir, skillReadError: 'EIO',
        });
    });

    it('adds a marketplace, browses, installs, sets scope settings, updates and removes', async () => {
        expect(await rpc.listExtensions({})).toMatchObject({ extensions: [{ id: 'plugin:global@coc' }], autoUpdate: false });
        await expect(rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const market = (await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'acme/market' })).extension!;
        expect(market).toMatchObject({ id: 'marketplace:team', kind: ExtensionKind.MARKETPLACE, source: 'acme/market', fetchedWith: 'me', pluginCount: 1, version: sha(1).slice(0, 12) });

        const catalog = (await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], available: true })).extensions;
        expect(catalog.map(x => [x.id, x.installed, x.supported, x.description])).toEqual([['plugin:global@coc', true, true, 'Global and bundled skills'], ['plugin:p@team', false, true, 'Does p']]);

        const installed = (await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' })).extension!;
        expect(installed).toMatchObject({ id: 'plugin:p@team', installed: true, enabled: true, version: '1.0.0', marketplace: 'team', skills: ['s'] });
        await expect(rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'x@nowhere' })).rejects.toMatchObject({ code: Code.NotFound });
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], available: true })).extensions.map(x => x.id)).toEqual(['plugin:global@coc', 'plugin:p@team']);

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
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], checkUpdates: true })).extensions.map(x => x.updateVersion)).toEqual(['', '']);
        expect((await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' })).extension?.version).toBe('1.0.0');
        expect((await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'team' })).extension?.id).toBe('marketplace:team');

        await expect(rpc.deleteExtension({ id: 'marketplace:team' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await rpc.deleteExtension({ id, deleteData: true });
        await rpc.deleteExtension({ id: 'marketplace:team' });
        expect((await rpc.listExtensions({})).extensions.map(x => x.id)).toEqual(['plugin:global@coc']);
        await expect(rpc.getExtension({ id: 'nope' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('shows what a catalog plugin adds without installing it', async () => {
        await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'acme/market' });
        const { extension } = await rpc.getExtension({ id: 'plugin:p@team' });
        expect(extension).toMatchObject({
            installed: false, supported: true, version: '1.0.0', description: 'Does p', skills: ['s'], hooks: false,
            homepage: `https://github.com/acme/market/tree/${sha(1)}/p`,
        });
        const listed = (await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN] })).extensions;
        expect(listed.map(x => x.id)).toEqual(['plugin:global@coc']);
        await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: 'p@team' });
        expect((await rpc.getExtension({ id: 'plugin:p@team' })).extension).toMatchObject({ installed: true, skills: ['s'], homepage: extension!.homepage });
        await expect(rpc.getExtension({ id: 'plugin:nope@team' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reports an unreadable private repo with the reason', async () => {
        await expect(rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'acme/secret' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringMatching(/No connected account can read acme\/secret/) });
    });
});
