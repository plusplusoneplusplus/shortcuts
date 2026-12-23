/**
 * N-API boundary tests for skill folder discovery.
 *
 * `rust/core/tests/skills.rs` pins the reader to the TypeScript it replaced.
 * Here the same golden runs through the addon, so the crossing is covered too:
 * JSON text parsed back into the very objects the TypeScript built (field
 * order, absent fields, a lone surrogate from a cut description), promises
 * for folder reads, and a synchronous parse.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    EFFECTIVE_SKILLS_MARKER,
    findEffectiveSkillsFolder,
    listGlobalSkills,
    listWorkspaceSkills,
    mirrorBundledSkills,
    nativeSkillsStatus,
    parseSkillMd,
    readSkillDirectory,
    readSkillFolder,
    skillFileReadError,
    withoutShadowedPluginSkills,
} from '../src/skills';

interface Content { utf8?: string; base64?: string }
interface Entry { path: string; kind: 'file' | 'dir' | 'symlink'; content?: Content; target?: string }
interface Golden {
    parse: { label: string; content: Content; json: string }[];
    folders: { label: string; entries: Entry[]; skills: string; details: { name: string; json: string | null }[] }[];
}

const golden = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/skills/golden.json'), 'utf-8'),
) as Golden;

const bytesOf = (content: Content): Buffer =>
    content.utf8 !== undefined ? Buffer.from(content.utf8, 'utf-8') : Buffer.from(content.base64 ?? '', 'base64');

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-boundary-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('skills capability', () => {
    it('reports the capability as loaded', () => {
        expect(nativeSkillsStatus().loaded).toBe(true);
    });

    it('parses every golden case synchronously', () => {
        for (const testCase of golden.parse) {
            const parsed = parseSkillMd(bytesOf(testCase.content).toString('utf-8'));
            expect(parsed).not.toBeInstanceOf(Promise);
            expect(JSON.stringify(parsed), testCase.label).toBe(testCase.json);
        }
    });

    it('keeps a lone surrogate from a description cut at 97 code units', () => {
        const parsed = parseSkillMd(`# T\n${'a'.repeat(96)}😀${'b'.repeat(20)}`);
        expect(parsed.description).toBe(`${'a'.repeat(96)}\ud83d...`);
    });

    it.skipIf(process.platform === 'win32')('reads every golden folder tree', async () => {
        for (const folder of golden.folders) {
            const dir = fs.mkdtempSync(path.join(root, 'tree-'));
            for (const entry of folder.entries) {
                const target = path.join(dir, entry.path);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                if (entry.kind === 'dir') fs.mkdirSync(target, { recursive: true });
                else if (entry.kind === 'file') fs.writeFileSync(target, bytesOf(entry.content!));
                else fs.symlinkSync(entry.target!, target);
            }
            const pending = readSkillFolder(dir);
            expect(pending).toBeInstanceOf(Promise);
            const skills = await pending;
            for (const skill of skills) {
                if (skill.name === 'skill-md-dir') {
                    expect(skill.readError).toBeTruthy();
                    delete skill.readError;
                }
            }
            expect(JSON.stringify(skills), folder.label).toBe(folder.skills);
            for (const detail of folder.details) {
                const skill = await readSkillDirectory(path.join(dir, detail.name), detail.name);
                if (skill && detail.name === 'skill-md-dir') {
                    expect(skill.readError).toBeTruthy();
                    delete skill.readError;
                }
                expect(skill === null ? null : JSON.stringify(skill), `${folder.label}: ${detail.name}`).toBe(detail.json);
            }
        }
    });

    it('lists nothing for a missing folder', async () => {
        expect(await readSkillFolder(path.join(root, 'missing'))).toEqual([]);
        expect(await readSkillDirectory(path.join(root, 'missing'), 'missing')).toBeNull();
    });

    it('checks a file or directory without reading it and reports a missing path', async () => {
        const file = path.join(root, 'file');
        fs.writeFileSync(file, 'fixture');
        expect(await skillFileReadError(file)).toBeNull();
        expect(await skillFileReadError(root)).toBeNull();
        expect(await skillFileReadError(path.join(root, 'missing'))).toBeTruthy();
    });

    it('reads a plain skill tree on every platform', async () => {
        const skill = path.join(root, 'one');
        fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\r\ndescription: |\r\n  block\r\n---\r\nBody');
        fs.writeFileSync(path.join(skill, 'scripts', 'b.sh'), '');
        fs.writeFileSync(path.join(skill, 'scripts', 'a.sh'), '');
        const expected = { name: 'one', description: 'block', promptBody: 'Body', references: [], scripts: ['a.sh', 'b.sh'] };
        expect(await readSkillFolder(root)).toEqual([expected]);
        expect(await readSkillDirectory(skill, 'one')).toEqual(expected);
    });
});

describe('effective skills folders', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-boundary-')); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    it('reads the marker into a plain object without an absent claudePlugin key', () => {
        const staged = path.join(tmp, 'staged');
        fs.mkdirSync(staged);
        fs.writeFileSync(path.join(staged, EFFECTIVE_SKILLS_MARKER), JSON.stringify({ shadowedPluginSkills: ['/a', 3] }));
        const found = findEffectiveSkillsFolder([path.join(tmp, 'none'), staged]);
        expect(found).toStrictEqual({ root: staged, shadowedPluginSkills: ['/a'] });
        expect(Object.keys(found!)).toEqual(['root', 'shadowedPluginSkills']);
        expect(findEffectiveSkillsFolder(undefined)).toBeUndefined();
        fs.writeFileSync(path.join(staged, EFFECTIVE_SKILLS_MARKER), 'null');
        expect(findEffectiveSkillsFolder([staged])).toBeUndefined();
    });

    it('mirrors a plugin without its shadowed skills and throws a readable error on failure', () => {
        const plugin = path.join(tmp, 'plug');
        for (const name of ['keep', 'lost']) {
            fs.mkdirSync(path.join(plugin, 'skills', name), { recursive: true });
            fs.writeFileSync(path.join(plugin, 'skills', name, 'SKILL.md'), name);
        }
        const folder = { root: path.join(tmp, 'staged'), claudePlugin: path.join(tmp, 'cp'), shadowedPluginSkills: [path.join(plugin, 'skills', 'lost')] };
        const [mirror] = withoutShadowedPluginSkills([plugin], folder);
        expect(path.dirname(mirror)).toBe(path.join(tmp, 'cp-mirrors'));
        expect(fs.readdirSync(path.join(mirror, 'skills'))).toEqual(['keep']);
        expect(withoutShadowedPluginSkills([plugin], { ...folder, claudePlugin: undefined })).toEqual([plugin]);

        fs.rmSync(path.join(tmp, 'cp-mirrors'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'cp-mirrors'), 'blocker');
        expect(() => withoutShadowedPluginSkills([plugin], folder)).toThrow(/^Cannot build the skill-filtered copy of plugin .*refusing to load it unfiltered/);
    });
});

describe('skill lists and mirroring', () => {
    const writeSkill = (folder: string, name: string, version = '1.0.0') => {
        fs.mkdirSync(path.join(root, folder, name), { recursive: true });
        fs.writeFileSync(path.join(root, folder, name, 'SKILL.md'), `---\ndescription: ${folder}\nmetadata:\n  version: ${version}\n---\n`);
    };

    it('merges a workspace\'s folders and labels each skill', async () => {
        writeSkill('repo/.github/skills', 'shared');
        writeSkill('member/.github/skills', 'from-member');
        writeSkill('data/skills', 'shared');
        writeSkill('data/skills', 'global');
        writeSkill('other/.github/skills', 'linked');
        writeSkill('drive', 'drive');
        const at = (...parts: string[]) => path.join(root, ...parts);
        const skills = await listWorkspaceSkills({
            workspaceId: 'ws', rootPath: at('repo'), dataDir: at('data'), homeDir: at('home'),
            members: [{ workspaceId: 'm', name: 'Member', rootPath: at('member') }],
            extraFolders: [at('other', '.github', 'skills')], globalExtraFolders: ['relative'], oneDriveDirs: [at('drive')],
            workspaces: [{ id: 'o', rootPath: at('other') }],
        });
        expect(skills.map(({ name, source, folderPath, sourceRepoId, folderLabel }) => ({ name, source, folderPath, sourceRepoId, folderLabel }))).toEqual([
            { name: 'from-member', source: 'repo-group-member', folderPath: at('member', '.github', 'skills'), sourceRepoId: 'm', folderLabel: 'Member' },
            { name: 'shared', source: 'repo', folderPath: at('repo', '.github', 'skills') },
            { name: 'global', source: 'global', folderPath: at('data', 'skills') },
            { name: 'linked', source: 'linked-repo', folderPath: at('other', '.github', 'skills'), sourceRepoId: 'o' },
            { name: 'drive', source: 'extra-folder', folderPath: at('drive') },
        ]);
        expect(skills[1]).toMatchObject({ description: 'repo/.github/skills', references: [], scripts: [] });
    });

    it('orders the global skills by use', async () => {
        for (const name of ['a', 'b', 'c']) writeSkill('data/skills', name);
        fs.writeFileSync(path.join(root, 'data', 'preferences.json'), JSON.stringify({ globalSkillUsage: { c: '2026-01-02', b: '2026-01-01' } }));
        expect((await listGlobalSkills(path.join(root, 'data'))).map(s => s.name)).toEqual(['c', 'b', 'a']);
    });

    it('mirrors new and newer skills, and reports what failed', async () => {
        const mirror = () => mirrorBundledSkills('commands', path.join(root, 'skills'), path.join(root, 'to'));
        writeSkill('skills', 'one');
        expect(await mirror()).toEqual([{ skillName: 'one', status: 'copied' }]);
        expect(await mirror()).toEqual([]);
        writeSkill('skills', 'one', '1.1.0');
        expect(await mirror()).toEqual([{ skillName: 'one', status: 'updated' }]);
        fs.mkdirSync(path.join(root, 'skills', 'empty'));
        expect(await mirror()).toEqual([{ skillName: 'empty', status: 'failed', error: 'Source skill does not exist' }]);
    });
});
