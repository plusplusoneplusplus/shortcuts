import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { CreateSandboxRequestSchema } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { getPluginService, GLOBAL_SKILLS_PLUGIN_ID, resetPluginServicesForTests, skillDirectoriesForPlugins } from '../../../src/server/plugins';
import { PluginService } from '../../../src/server/plugins/plugin-service';
import { GitHubSource } from '../../../src/server/plugins/github-source';
import { resolveSkillConfig } from '../../../src/server/executors/skill-config-resolver';
import { pluginSnapshotForSandbox } from '../../../src/server/sandboxes/sandbox-plugin-snapshot';
import { parseSandboxPluginSnapshot, sandboxPlugins, saveSandboxPluginSnapshot, SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES } from '../../../src/server/sandboxes/sandbox-plugins';
import { createSandboxRequestJson, createSandboxRequestMessage } from '../../../src/server/sandboxes/sandbox-messages';
import { fakeGitHub, makeTarball, sha } from '../plugins/fake-github';

const unavailable = vi.hoisted(() => ({ path: '', reads: 0, probeError: '', statError: false }));
vi.mock('../../../src/server/skills/skill-handler', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../src/server/skills/skill-handler')>();
    return {
        ...actual,
        inspectGlobalSkill: (folder: string, name: string) => {
            if (path.join(folder, name, 'SKILL.md') === unavailable.path && unavailable.probeError) {
                return Promise.resolve({ name, readError: unavailable.probeError });
            }
            return actual.inspectGlobalSkill(folder, name);
        },
    };
});
vi.mock('fs/promises', async importOriginal => {
    const actual = await importOriginal<typeof import('fs/promises')>();
    return {
        ...actual,
        stat: (file: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
            if (file === unavailable.path && unavailable.statError) {
                return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
            }
            return actual.stat(file, options);
        },
        readFile: (file: Parameters<typeof actual.readFile>[0], options?: Parameters<typeof actual.readFile>[1]) => {
            if (file === unavailable.path) {
                unavailable.reads++;
                return Promise.reject(Object.assign(new Error('ETIMEDOUT: connection timed out, read'), { code: 'ETIMEDOUT' }));
            }
            return actual.readFile(file, options);
        },
    };
});

function write(file: string, value: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
}

describe('remote sandbox plugins', () => {
    let tmp: string;
    let source: string;
    let host: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-plugins-'));
        source = path.join(tmp, 'source');
        host = path.join(tmp, 'host');
    });
    afterEach(() => {
        unavailable.path = '';
        unavailable.reads = 0;
        unavailable.probeError = '';
        unavailable.statError = false;
        vi.restoreAllMocks();
        resetPluginServicesForTests();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('forwards project-enabled plugins and Global skills without mixing the host settings', async () => {
        write(path.join(source, 'skills', 'shared', 'SKILL.md'), 'source global');
        const extra = path.join(tmp, 'extra');
        write(path.join(extra, 'shared', 'SKILL.md'), 'shadowed global');
        write(path.join(extra, 'extra', 'SKILL.md'), 'extra global');
        const plugin = path.join(tmp, 'team-plugin');
        write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'team-plugin' }));
        write(path.join(plugin, 'skills', 'shared', 'SKILL.md'), 'plugin wins');
        const service = getPluginService(source);
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const installed = await service.install(plugin);
        await service.setEnabled(installed.id, 'global', false);
        await service.setEnabled(installed.id, 'project', true, 'project');
        write(path.join(source, 'preferences.json'), JSON.stringify({ globalDisabledSkills: ['extra'] }));
        const sent = await pluginSnapshotForSandbox(store, source, 'project', { globalExtraFolders: [extra], autoDetectDefaultFolders: false });
        expect(sent.plugins.map(item => item.id)).toEqual([installed.id]);
        expect(sent.globalSkills.find(skill => skill.name === 'shared')?.files[0].content).toBe(Buffer.from('source global').toString('base64'));

        const request = { repos: [], pluginSnapshot: sent };
        const wire = create(CreateSandboxRequestSchema, createSandboxRequestMessage(request));
        const received = createSandboxRequestJson(fromBinary(CreateSandboxRequestSchema, toBinary(CreateSandboxRequestSchema, wire)));
        expect(received).toEqual(request);
        await saveSandboxPluginSnapshot(host, 'sandbox-test', received.pluginSnapshot);
        await saveSandboxPluginSnapshot(host, 'sandbox-test', { ...sent, globalEnabled: false });
        write(path.join(host, 'skills', 'host-only', 'SKILL.md'), 'host global');
        write(path.join(host, 'preferences.json'), JSON.stringify({ globalDisabledSkills: ['shared'] }));
        const forwarded = await sandboxPlugins(host, 'sandbox-test');
        expect(forwarded?.globalEnabled).toBe(true);
        const result = await resolveSkillConfig(store, host, 'sandbox-test', undefined, {
            unifiedSkills: true,
            pluginSkillDirectories: await skillDirectoriesForPlugins(forwarded!.plugins),
            globalEnabled: forwarded!.globalEnabled,
            forwardedGlobal: { skillDirectory: forwarded!.globalSkillsDir, disabledSkills: forwarded!.globalDisabledSkills },
        });
        const staged = result.skillDirectories![0];
        expect(fs.readFileSync(path.join(staged, 'shared', 'SKILL.md'), 'utf8')).toBe('plugin wins');
        expect(fs.existsSync(path.join(staged, 'extra'))).toBe(false);
        expect(fs.existsSync(path.join(staged, 'host-only'))).toBe(false);
        expect(result.disabledSkills).toEqual(['extra']);
    });

    it('does not forward Global or a plugin disabled in the project', async () => {
        write(path.join(source, 'skills', 'one', 'SKILL.md'), 'x');
        const plugin = path.join(tmp, 'local-plugin');
        write(path.join(plugin, 'SKILL.md'), 'x');
        const service = getPluginService(source);
        const installed = await service.install(plugin);
        await service.setEnabled(GLOBAL_SKILLS_PLUGIN_ID, 'project', false, 'project');
        await service.setEnabled(installed.id, 'project', false, 'project');
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const snapshot = await pluginSnapshotForSandbox(store, source, 'project', { autoDetectDefaultFolders: false });
        expect(snapshot).toMatchObject({ globalEnabled: false, globalSkills: [], plugins: [] });
    });

    it('preserves the name of a plugin that is itself a skill', async () => {
        const plugin = path.join(tmp, 'single-skill');
        write(path.join(plugin, 'SKILL.md'), 'single');
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await getPluginService(source).install(plugin);
        const snapshot = await pluginSnapshotForSandbox(store, source, 'project', { autoDetectDefaultFolders: false });
        await saveSandboxPluginSnapshot(host, 'sandbox-test', snapshot);
        const forwarded = await sandboxPlugins(host, 'sandbox-test');
        const result = await resolveSkillConfig(store, host, 'sandbox-test', undefined, {
            unifiedSkills: true,
            pluginSkillDirectories: await skillDirectoriesForPlugins(forwarded!.plugins),
            forwardedGlobal: { skillDirectory: forwarded!.globalSkillsDir, disabledSkills: [] },
        });
        expect(fs.readFileSync(path.join(result.skillDirectories![0], 'single-skill', 'SKILL.md'), 'utf8')).toBe('single');
    });

    it('forwards a configured folder that is itself a Global skill', async () => {
        const folder = path.join(tmp, 'standalone');
        write(path.join(folder, 'SKILL.md'), 'standalone');
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const snapshot = await pluginSnapshotForSandbox(store, source, 'project', { globalExtraFolders: [folder], autoDetectDefaultFolders: false });
        expect(snapshot.globalSkills.find(skill => skill.name === 'standalone')?.files).toContainEqual({
            path: 'SKILL.md', content: Buffer.from('standalone').toString('base64'),
        });
    });

    it('identifies an unreadable skill and does not read it once disabled', async () => {
        const skill = path.join(source, 'skills', 'offline', 'SKILL.md');
        write(skill, 'cloud skill');
        unavailable.path = skill;
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const snapshot = () => pluginSnapshotForSandbox(store, source, 'project', { autoDetectDefaultFolders: false });

        await expect(snapshot()).rejects.toThrow(`Cannot forward skill or plugin files from "${path.dirname(skill)}": ETIMEDOUT`);
        await expect(snapshot()).rejects.toThrow('#skills/installed/offline');
        write(path.join(source, 'preferences.json'), JSON.stringify({ globalDisabledSkills: ['offline'] }));
        const result = await snapshot();
        expect(result.globalDisabledSkills).toContain('offline');
        expect(result.globalSkills.some(item => item.name === 'offline')).toBe(false);
    });

    it('does not read a dataless SKILL.md while preparing a sandbox', async () => {
        const skill = path.join(source, 'skills', 'offline', 'SKILL.md');
        write(skill, 'fixture');
        unavailable.path = skill;
        unavailable.probeError = 'dataless placeholder';
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await expect(pluginSnapshotForSandbox(store, source, 'project', { autoDetectDefaultFolders: false }))
            .rejects.toThrow('dataless placeholder');
        expect(unavailable.reads).toBe(0);
    });

    it('links to the skill when checking SKILL.md fails', async () => {
        const skill = path.join(source, 'skills', 'offline', 'SKILL.md');
        write(skill, 'fixture');
        unavailable.path = skill;
        unavailable.statError = true;
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await expect(pluginSnapshotForSandbox(store, source, 'project', { autoDetectDefaultFolders: false }))
            .rejects.toThrow(/EIO.*#skills\/installed\/offline/);
        expect(unavailable.reads).toBe(0);
    });

    it('installs a marketplace plugin at its pinned commit, only once, in the sandbox', async () => {
        const tarball = makeTarball({ 'plugin/.claude-plugin/plugin.json': '{"name":"example"}', 'plugin/skills/x/SKILL.md': 'x' });
        const download = vi.spyOn(GitHubSource.prototype, 'tarball').mockResolvedValue(tarball);
        const snapshot = {
            globalEnabled: true, globalDisabledSkills: [], globalSkills: [],
            plugins: [{ id: 'example@market', source: { kind: 'github' as const, host: 'github.com', owner: 'team', repo: 'market', sha: sha(1), path: 'plugin' } }],
        };
        await saveSandboxPluginSnapshot(host, 'sandbox-test', snapshot);
        const [first, concurrent] = await Promise.all([sandboxPlugins(host, 'sandbox-test'), sandboxPlugins(host, 'sandbox-test')]);
        expect(concurrent).toEqual(first);
        expect(download).toHaveBeenCalledOnce();
        expect(download).toHaveBeenCalledWith({ host: 'github.com', owner: 'team', repo: 'market' }, sha(1));
        expect(fs.readFileSync(path.join(first!.plugins[0].dir, 'skills', 'x', 'SKILL.md'), 'utf8')).toBe('x');
        await sandboxPlugins(host, 'sandbox-test');
        expect(download).toHaveBeenCalledOnce();
        expect(fs.existsSync(path.join(host, 'plugins', 'state.json'))).toBe(false);
    });

    it('sends the installed marketplace commit, not a local cache path', async () => {
        const github = fakeGitHub({
            'team/market': {
                refs: { main: sha(1) },
                commits: { [sha(1)]: {
                    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'team', plugins: [{ name: 'example', source: './plugin' }] }),
                    'plugin/.claude-plugin/plugin.json': '{"name":"example"}',
                    'plugin/skills/x/SKILL.md': 'x',
                } },
            },
        });
        const service = new PluginService(source, { tokenFor: async () => ({}), fetch: github.fetch });
        await service.addMarketplace('team/market');
        await service.install('example@team');
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const snapshot = await pluginSnapshotForSandbox(store, source, 'project', { autoDetectDefaultFolders: false });
        expect(snapshot.plugins).toEqual([{
            id: 'example@team',
            source: { kind: 'github', host: 'github.com', owner: 'team', repo: 'market', sha: sha(1), path: 'plugin' },
        }]);
    });

    it('surfaces installation errors and retries without loading host plugins', async () => {
        const tarball = makeTarball({ '.claude-plugin/plugin.json': '{"name":"example"}' });
        const download = vi.spyOn(GitHubSource.prototype, 'tarball')
            .mockRejectedValueOnce(new Error('Cannot read marketplace'))
            .mockResolvedValueOnce(tarball);
        await saveSandboxPluginSnapshot(host, 'sandbox-test', {
            globalEnabled: true, globalDisabledSkills: [], globalSkills: [],
            plugins: [{ id: 'example@market', source: { kind: 'github', host: 'github.com', owner: 'team', repo: 'market', sha: sha(1) } }],
        });
        await expect(sandboxPlugins(host, 'sandbox-test')).rejects.toThrow('Cannot read marketplace');
        expect((await sandboxPlugins(host, 'sandbox-test'))?.plugins).toHaveLength(1);
        expect(download).toHaveBeenCalledTimes(2);
    });

    it('rejects unsafe paths, duplicate names and payloads over 4 MB', () => {
        const snapshot = { globalEnabled: true, globalDisabledSkills: [], globalSkills: [], plugins: [] };
        expect(() => parseSandboxPluginSnapshot({ ...snapshot, globalSkills: [{ name: '..', files: [] }] })).toThrow();
        expect(() => parseSandboxPluginSnapshot({ ...snapshot, globalSkills: [{ name: 'x', files: [{ path: '../escape', content: '' }] }] })).toThrow();
        expect(() => parseSandboxPluginSnapshot({ ...snapshot, globalSkills: [{ name: 'x', files: [] }, { name: 'x', files: [] }] })).toThrow(/duplicate/);
        expect(() => parseSandboxPluginSnapshot({ ...snapshot, plugins: [{ id: '..@team', source: { kind: 'files', files: [] } }] })).toThrow();
        expect(() => parseSandboxPluginSnapshot({ ...snapshot, globalSkills: [{ name: 'con', files: [] }] })).toThrow();
        const empty = { ...snapshot, globalDisabledSkills: [''] };
        const length = SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES - Buffer.byteLength(JSON.stringify(empty));
        expect(() => parseSandboxPluginSnapshot({ ...empty, globalDisabledSkills: ['a'.repeat(length)] })).not.toThrow();
        expect(() => parseSandboxPluginSnapshot({ ...empty, globalDisabledSkills: ['a'.repeat(length + 1)] })).toThrow(/4 MB/);
    });
});
