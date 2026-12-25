/** The skills among a chat's slash commands: which folders they come from, what is read of each, and how long a list is kept. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionSetting, SkillOrigin } from '@plusplusoneplusplus/coc-api';
import { getRepoDataPath, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { ENDEV_STATUS_CACHE_FILE, ENDEV_XDPU_SKILL_NAME } from '../../src/server/endev/endev-detector';
import { loadSkillsForWorkspace, skillCache } from '../../src/server/skills/skill-handler';
import { createSkillOps, readSkillFolderConfig } from '../../src/server/skills/skill-ops';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { createMockProcessStore } from './helpers/mock-process-store';

// Skill folders in the home folder of this machine are not looked at.
vi.mock('os', async importOriginal => {
    const actual = await importOriginal<typeof import('os')>();
    return { ...actual, homedir: vi.fn(actual.homedir) };
});

const ID = 'ws-skills';
let dir: string;
let repo: string;
let dataDir: string;
let workspaces: WorkspaceInfo[];
let config: { globalExtraFolders?: unknown; autoDetectDefaultFolders?: unknown } | undefined;
let store: ReturnType<typeof createMockProcessStore>;

const folder = (...names: string[]) => {
    const made = path.join(dir, ...names);
    fs.mkdirSync(made, { recursive: true });
    return made;
};
const skill = (root: string, name: string, text = `# ${name}`) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'SKILL.md'), text);
    return path.join(root, name);
};
const own = () => path.join(repo, '.github', 'skills');
const configFile = {
    loadConfigFile: () => {
        if (config === undefined) {throw new Error('not a config file');}
        return { skills: config } as never;
    },
    getConfigFilePath: () => 'config.yaml',
};
const list = (repoId = ID) => createSkillOps({ store, dataDir, config: configFile }).list(repoId);
const names = async (repoId = ID) => (await list(repoId)).map(s => s.name).sort();

beforeEach(() => {
    skillCache.clear();
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-skills-')));
    vi.mocked(os.homedir).mockReturnValue(folder('home'));
    [repo, dataDir] = [folder('repo'), folder('data')];
    workspaces = [{ id: ID, name: 'Repo', rootPath: repo }];
    config = {};
    store = createMockProcessStore();
    store.getWorkspaces = vi.fn(async () => workspaces);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the skills of a repo', () => {
    it('come with their frontmatter, references and scripts, and no body', async () => {
        const one = skill(own(), 'one', '---\nname: one\ndescription: A test skill\nversion: 1.2.0\nvariables: [input, context]\noutput: [result, summary]\n---\n\n# One\n');
        for (const file of ['references/ref1.prompt.md', 'references/ref2.prompt.md', 'scripts/helper.py']) {
            fs.mkdirSync(path.dirname(path.join(one, file)), { recursive: true });
            fs.writeFileSync(path.join(one, file), 'x');
        }
        const [listed] = await list();
        expect(listed).toMatchObject({
            id: 'skill:one', name: 'one', description: 'A test skill', version: '1.2.0', variables: ['input', 'context'], output: ['result', 'summary'],
            references: ['ref1.prompt.md', 'ref2.prompt.md'], scripts: ['helper.py'], origin: SkillOrigin.REPO, enabled: true, installed: true,
        });
        expect(listed.body).toBe('');
    });

    it('are those of the repo, the global folder, extra folders and other repos', async () => {
        const [extra, everywhere, linked] = [folder('extra'), folder('everywhere'), folder('linked')];
        skill(own(), 'local');
        skill(path.join(dataDir, 'skills'), 'global');
        skill(extra, 'extra');
        skill(everywhere, 'everywhere');
        skill(path.join(linked, '.github', 'skills'), 'linked');
        config = { globalExtraFolders: [everywhere] };
        workspaces = [{ ...workspaces[0], extraSkillFolders: [extra, linked] }, { id: 'ws-linked', name: 'Linked', rootPath: linked }];
        const from = Object.fromEntries((await list()).map(s => [s.name, [s.origin, s.path, s.originRepoId]]));
        expect(from).toEqual({
            local: [SkillOrigin.REPO, own(), ''], global: [SkillOrigin.GLOBAL, path.join(dataDir, 'skills'), ''],
            extra: [SkillOrigin.EXTRA_FOLDER, extra, ''], everywhere: [SkillOrigin.GLOBAL_EXTRA_FOLDER, everywhere, ''],
            linked: [SkillOrigin.LINKED_REPO, path.join(linked, '.github', 'skills'), 'ws-linked'],
        });
    });

    it('are kept until the list is forgotten', async () => {
        const first = skill(own(), 'first');
        expect(await names()).toEqual(['first']);
        fs.rmSync(first, { recursive: true });
        skill(own(), 'second');
        expect(await names()).toEqual(['first']);
        skillCache.clear();
        expect(await names()).toEqual(['second']);
    });

    it('say which are off, also of a name that no folder has', async () => {
        skill(own(), 'here');
        workspaces = [{ ...workspaces[0], disabledSkills: ['here', 'gone'] }];
        fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ globalDisabledSkills: ['elsewhere'] }));
        const { OFF, UNSPECIFIED } = ExtensionSetting;
        expect((await list()).map(s => [s.name, s.installed, s.enabled, s.globalSetting, s.repoSetting])).toEqual([
            ['here', true, false, UNSPECIFIED, OFF], ['elsewhere', false, false, OFF, UNSPECIFIED], ['gone', false, false, UNSPECIFIED, OFF],
        ]);
    });

    it('of a repo that is not known are an error', async () => {
        await expect(list('nobody')).rejects.toThrow('repo nobody not found');
    });

    it('have the EnDev ones only where EnDev works', async () => {
        const plugins = folder('repo', '.endev', 'copilot', 'skills');
        skill(own(), ENDEV_XDPU_SKILL_NAME);
        skill(plugins, 'endev-plugin-skill');
        const status = getRepoDataPath(dataDir, ID, ENDEV_STATUS_CACHE_FILE);
        fs.mkdirSync(path.dirname(status), { recursive: true });
        for (const eligible of [false, true]) {
            fs.writeFileSync(status, JSON.stringify({
                workspaceId: ID, workspaceRoot: repo, eligible, reason: eligible ? 'eligible' : 'not-xdpu-workspace', nativeWsl: true, xDpuWorkspace: eligible,
                hasSetupFiles: eligible, setupFiles: eligible ? ['.endev'] : [], ...(eligible ? { pluginSkillFolder: plugins } : {}), checkedAt: new Date().toISOString(), cached: false,
            }));
            skillCache.clear();
            expect(await names()).toEqual(eligible ? [ENDEV_XDPU_SKILL_NAME, 'endev-plugin-skill'].sort() : []);
        }
    });
});

it('the global skills come most recently used first', async () => {
    for (const name of ['alpha', 'beta', 'gamma']) {skill(path.join(dataDir, 'skills'), name);}
    fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ globalSkillUsage: { gamma: '2026-01-15T10:00:00.000Z', beta: '2026-01-10T10:00:00.000Z' } }));
    expect((await list('')).map(s => s.name)).toEqual(['gamma', 'beta', 'alpha']);
});

it('a project has the skills of the repos that are still there', async () => {
    skill(path.join(dataDir, 'skills'), 'review');
    skill(own(), 'deploy');
    const group = await createRepoGroup(dataDir, store, { name: 'Both', members: [ID] });
    workspaces = [...workspaces, { id: group.id, name: 'Both', rootPath: path.join(dataDir, 'repos', group.id) }];
    const member = (await list(group.id)).find(s => s.name === 'deploy');
    expect(member).toMatchObject({ origin: SkillOrigin.PROJECT_REPO, originRepoId: ID });
    expect(await names(group.id)).toEqual(['deploy', 'review']);
    fs.rmSync(repo, { recursive: true });
    skillCache.clear();
    expect(await names(group.id)).toEqual(['review']);
    expect(fs.existsSync(path.join(dataDir, 'repos', group.id, '.github'))).toBe(false);
});

describe('the global extra folders', () => {
    const load = (globalExtraFolders: string[]) => loadSkillsForWorkspace(workspaces[0], undefined, store, { globalExtraFolders });

    it('the first folder with a name wins', async () => {
        const [first, second] = [folder('first'), folder('second')];
        skill(first, 'shared', '---\ndescription: from first\n---');
        skill(second, 'shared', '---\ndescription: from second\n---');
        expect(await load([first, second])).toMatchObject([{ name: 'shared', folderPath: first, description: 'from first' }]);
    });

    it('entries that are no folder are left out, and ~ is the home folder', async () => {
        skill(folder('valid'), 'valid');
        skill(folder('home', 'my-skills'), 'tilde');
        const found = await load(['', '   ', 'relative/path', 42 as never, null as never, undefined as never, path.join(dir, 'valid'), '~/my-skills']);
        expect(found.map(s => [s.name, s.source])).toEqual([['valid', 'global-extra-folder'], ['tilde', 'global-extra-folder']]);
    });

    it('default ones are found unless that is off', async () => {
        skill(folder('home', 'OneDrive', 'skills'), 'auto');
        expect(await names()).toEqual(['auto']);
        skillCache.clear();
        config = { autoDetectDefaultFolders: false };
        expect(await names()).toEqual([]);
    });

    it('a config file that cannot be read gives the defaults', () => {
        config = { globalExtraFolders: ['/a', 3], autoDetectDefaultFolders: false };
        expect(readSkillFolderConfig(configFile)).toEqual({ globalExtraFolders: ['/a'], autoDetectDefaultFolders: false });
        config = { globalExtraFolders: 'x', autoDetectDefaultFolders: 'x' };
        expect(readSkillFolderConfig(configFile)).toEqual({ globalExtraFolders: [], autoDetectDefaultFolders: true });
        config = undefined;
        expect(readSkillFolderConfig(configFile)).toEqual({ globalExtraFolders: [], autoDetectDefaultFolders: true });
    });
});
