import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionService, ExtensionSetting, InstallAction, SkillFolderStatus, SkillOrigin,
} from '@plusplusoneplusplus/coc-api';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createSkillOps } from '../../../src/server/skills/skill-ops';
import { skillCache } from '../../../src/server/skills/skill-handler';
import { createMockProcessStore } from '../helpers/mock-process-store';

const writeSkill = (root: string, name: string, extra: Record<string, string> = {}) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\nDo ${name}.`);
    for (const [rel, text] of Object.entries(extra)) {
        fs.mkdirSync(path.dirname(path.join(root, name, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, name, rel), text);
    }
};

describe('Connect RPC: ExtensionService (skills and skill folders)', () => {
    let tmp: string;
    let dataDir: string;
    let repoA: string;
    let repoB: string;
    let config: CLIConfig;
    let rpc: ReturnType<typeof createClient<typeof ExtensionService>>;
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        skillCache.clear();
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-ext-skills-'));
        dataDir = path.join(tmp, 'data');
        repoA = path.join(tmp, 'a');
        repoB = path.join(tmp, 'b');
        writeSkill(path.join(dataDir, 'skills'), 'draft');
        writeSkill(path.join(repoA, '.github', 'skills'), 'impl', { 'references/api.md': '# API', 'scripts/run.sh': 'echo hi' });
        writeSkill(path.join(repoB, '.github', 'skills'), 'deploy');
        config = { skills: { autoDetectDefaultFolders: false } } as CLIConfig;
        store = createMockProcessStore({ initialWorkspaces: [{ id: 'a', name: 'A', rootPath: repoA }, { id: 'b', name: 'B', rootPath: repoB }] });
        const skills = createSkillOps({
            store, dataDir,
            config: { loadConfigFile: () => config, updateConfigFile: async (_p, change) => { config = change(config); }, getConfigFilePath: () => path.join(dataDir, 'config.yaml') },
        });
        const transport = createRouterTransport(router => {
            router.service(ExtensionService, createExtensionService({ dataDir, isEnabled: () => false, skills }));
        });
        rpc = createClient(ExtensionService, transport);
    });

    afterEach(() => {
        skillCache.clear();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const list = async (repoId: string, available = false) =>
        (await rpc.listExtensions({ kinds: [ExtensionKind.SKILL], repoId, available })).extensions;

    it('lists global skills, and a repo\'s own plus global ones, without the plugins flag', async () => {
        expect((await list('')).map(s => [s.id, s.origin, s.enabled])).toEqual([['skill:draft', SkillOrigin.GLOBAL, true]]);
        const repo = await list('a');
        expect(repo.map(s => [s.name, s.origin])).toEqual([['impl', SkillOrigin.REPO], ['draft', SkillOrigin.GLOBAL]]);
        expect(repo[0]).toMatchObject({ kind: ExtensionKind.SKILL, description: 'impl skill', references: ['api.md'], scripts: ['run.sh'], body: '' });
        await expect(list('nope')).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads a skill with its body and one of its files, and refuses paths outside it', async () => {
        const got = await rpc.getExtension({ id: 'skill:impl', repoId: 'a', filePath: 'references/api.md' });
        expect(got.extension).toMatchObject({ name: 'impl', relativePath: path.join('.github', 'skills', 'impl') });
        expect(got.extension?.body).toContain('Do impl.');
        expect([got.fileContent, Number(got.fileSize)]).toEqual(['# API', 5]);
        await expect(rpc.getExtension({ id: 'skill:impl', repoId: 'a', filePath: '../../x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(rpc.getExtension({ id: 'skill:impl', repoId: 'a', filePath: 'missing.md' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(rpc.getExtension({ id: 'skill:../x', repoId: 'a' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('turns skills off per repo and globally, each repo on its own', async () => {
        const off = (id: string, field: 'repoSetting' | 'globalSetting', repoId = '') =>
            rpc.updateExtension({ extension: { id, [field]: ExtensionSetting.OFF }, updateMask: { paths: [field === 'repoSetting' ? 'repo_setting' : 'global_setting'] }, repoId });
        const res = await off('skill:impl', 'repoSetting', 'a');
        expect(res.extension).toMatchObject({ enabled: false, repoSetting: ExtensionSetting.OFF });
        expect((await store.getWorkspaces()).find(w => w.id === 'a')?.disabledSkills).toEqual(['impl']);
        expect((await store.getWorkspaces()).find(w => w.id === 'b')?.disabledSkills ?? []).toEqual([]);
        await off('skill:draft', 'globalSetting');
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf-8')).globalDisabledSkills).toEqual(['draft']);
        expect((await list('b')).map(s => [s.name, s.enabled, s.globalSetting])).toEqual([['deploy', true, 0], ['draft', false, ExtensionSetting.OFF]]);
        await rpc.updateExtension({ extension: { id: 'skill:impl', repoSetting: ExtensionSetting.UNSPECIFIED }, updateMask: { paths: ['repo_setting'] }, repoId: 'a' });
        expect((await store.getWorkspaces()).find(w => w.id === 'a')?.disabledSkills).toEqual([]);
        await expect(rpc.updateExtension({ extension: { id: 'skill:impl' }, updateMask: { paths: ['repo_setting'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(rpc.updateExtension({ extension: { id: 'skill:impl' }, updateMask: { paths: ['chat_setting'] }, repoId: 'a' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('lists bundled skills as available, dry-runs and installs them, then deletes one', async () => {
        const available = (await list('a', true)).filter(s => !s.installed);
        expect(available.length).toBeGreaterThan(0);
        expect(available.every(s => s.origin === SkillOrigin.BUNDLED)).toBe(true);
        const name = available[0].name;
        const found = await rpc.installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId: 'a', names: [name], dryRun: true });
        expect(found.extensions.map(s => [s.name, s.installed])).toEqual([[name, false]]);
        expect(fs.existsSync(path.join(repoA, '.github', 'skills', name))).toBe(false);
        const installed = await rpc.installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId: 'a', names: [name] });
        expect(installed.results.map(r => [r.name, r.action])).toEqual([[name, InstallAction.INSTALLED]]);
        expect(installed.extensions.map(s => [s.name, s.origin])).toEqual([[name, SkillOrigin.REPO]]);
        const again = await rpc.installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId: 'a', names: [name] });
        expect(again.results.map(r => r.action)).toEqual([InstallAction.SKIPPED]);
        await rpc.deleteExtension({ id: `skill:${name}`, repoId: 'a' });
        expect(fs.existsSync(path.join(repoA, '.github', 'skills', name))).toBe(false);
        await expect(rpc.deleteExtension({ id: 'skill:draft', repoId: 'a' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(rpc.installExtension({ kind: ExtensionKind.SKILL, source: 'not a source at all', repoId: 'a' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('adds and removes extra skill folders per repo and globally, and sets auto-detect', async () => {
        const extra = path.join(tmp, 'team');
        writeSkill(extra, 'shared');
        const added = await rpc.installExtension({ kind: ExtensionKind.SKILL_FOLDER, source: extra, repoId: 'a' });
        expect(added.extension).toMatchObject({ id: `skill-folder:${extra}`, origin: SkillOrigin.EXTRA_FOLDER, folderStatus: SkillFolderStatus.AVAILABLE, skillCount: 1, configured: extra });
        expect((await store.getWorkspaces()).find(w => w.id === 'a')?.extraSkillFolders).toEqual([extra]);
        expect((await list('a')).some(s => s.name === 'shared')).toBe(true);
        expect((await list('b')).some(s => s.name === 'shared')).toBe(false);
        const folders = (await rpc.listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER], repoId: 'a' })).extensions;
        expect(folders.map(f => f.origin)).toEqual([SkillOrigin.REPO, SkillOrigin.GLOBAL, SkillOrigin.EXTRA_FOLDER, SkillOrigin.BUNDLED]);
        await rpc.deleteExtension({ id: `skill-folder:${extra}`, repoId: 'a' });
        expect((await store.getWorkspaces()).find(w => w.id === 'a')?.extraSkillFolders).toEqual([]);
        await expect(rpc.deleteExtension({ id: `skill-folder:${extra}`, repoId: 'a' })).rejects.toMatchObject({ code: Code.NotFound });

        await rpc.installExtension({ kind: ExtensionKind.SKILL_FOLDER, source: 'relative/path' });
        const global = (await rpc.listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER] })).extensions;
        expect(global.find(f => f.configured === 'relative/path')).toMatchObject({ origin: SkillOrigin.GLOBAL_EXTRA_FOLDER, folderStatus: SkillFolderStatus.SKIPPED, global: true });
        expect(config.skills?.globalExtraFolders).toEqual(['relative/path']);
        await rpc.deleteExtension({ id: 'skill-folder:relative/path' });
        expect(config.skills?.globalExtraFolders).toEqual([]);

        await rpc.updateExtension({ extension: { autoDetect: ExtensionSetting.ON }, updateMask: { paths: ['auto_detect'] } });
        expect((await rpc.listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER] })).autoDetect).toBe(true);
        expect(config.skills?.autoDetectDefaultFolders).toBe(true);
    });
});
