/**
 * Tests for OneDrive skill directory support in loadSkillsForWorkspace.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// Capture real homedir before any mock takes effect.
// eslint-disable-next-line no-var
var _realHomedir: string;

vi.mock('os', async (importOriginal) => {
    const actual = await importOriginal<typeof import('os')>();
    _realHomedir = actual.homedir();
    return {
        ...actual,
        homedir: vi.fn(() => _realHomedir),
    };
});

// Lets a test hold one folder's read open, like a cloud folder that is slow to answer.
const slowFolders = new Map<string, Promise<void>>();
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...actual,
        readSkillFolder: async (folder: string) => {
            await slowFolders.get(folder);
            return actual.readSkillFolder(folder);
        },
    };
});

import { loadSkillsForWorkspace, resetSlowSkillFolderCache, skillCache, SLOW_SKILL_FOLDER_WAIT_MS } from '../../src/server/skills/skill-handler';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { WorkspaceInfo } from '@plusplusoneplusplus/forge';

describe('loadSkillsForWorkspace — OneDrive skill directories', () => {
    let tmpDir: string;
    let workspaceDir: string;
    let store: ReturnType<typeof createMockProcessStore>;
    const workspaceId = 'ws-onedrive-test';

    beforeEach(() => {
        skillCache.clear();
        slowFolders.clear();
        resetSlowSkillFolderCache();
        
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-od-'));
        workspaceDir = path.join(tmpDir, 'repo');
        fs.mkdirSync(workspaceDir, { recursive: true });
        store = createMockProcessStore({
            initialWorkspaces: [{
                id: workspaceId,
                name: 'Test Workspace',
                rootPath: workspaceDir,
            } as WorkspaceInfo],
        });
        store.getWorkspaces = vi.fn(async () => [{
            id: workspaceId,
            name: 'Test Workspace',
            rootPath: workspaceDir,
        } as WorkspaceInfo]);
        vi.mocked(os.homedir).mockImplementation(() => _realHomedir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('includes skills from OneDrive/.github/skills', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveSkillsDir = path.join(fakeHome, 'OneDrive', '.github', 'skills');
        fs.mkdirSync(path.join(oneDriveSkillsDir, 'od-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveSkillsDir, 'od-skill', 'SKILL.md'), '---\ndescription: OneDrive skill\n---\n# od-skill');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        const odSkill = skills.find(s => s.name === 'od-skill');
        expect(odSkill).toBeDefined();
        expect(odSkill!.source).toBe('extra-folder');
        expect(odSkill!.folderPath).toBe(oneDriveSkillsDir);
        expect(odSkill!.description).toBe('OneDrive skill');
    });

    it('does not wait long for a slow OneDrive folder, and uses its skills once the read lands', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveSkillsDir = path.join(fakeHome, 'OneDrive', 'skills');
        fs.mkdirSync(path.join(oneDriveSkillsDir, 'cloud-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveSkillsDir, 'cloud-skill', 'SKILL.md'), '# cloud-skill');
        fs.mkdirSync(path.join(workspaceDir, '.github', 'skills', 'repo-skill'), { recursive: true });
        fs.writeFileSync(path.join(workspaceDir, '.github', 'skills', 'repo-skill', 'SKILL.md'), '# repo-skill');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);
        let release: () => void = () => undefined;
        slowFolders.set(path.normalize(oneDriveSkillsDir), new Promise<void>(resolve => { release = resolve; }));

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const started = Date.now();
        const first = await loadSkillsForWorkspace(ws, undefined, store);
        expect(Date.now() - started).toBeLessThan(SLOW_SKILL_FOLDER_WAIT_MS + 1_000);
        expect(first.map(s => s.name)).toContain('repo-skill');
        expect(first.find(s => s.name === 'cloud-skill')).toBeUndefined();

        // The read finishes in the background; the next list has it even if the folder is slow again.
        release();
        await vi.waitFor(async () => {
            slowFolders.set(path.normalize(oneDriveSkillsDir), new Promise<void>(() => undefined));
            const next = await loadSkillsForWorkspace(ws, undefined, store);
            expect(next.find(s => s.name === 'cloud-skill')?.folderPath).toBe(oneDriveSkillsDir);
        }, { timeout: 5_000, interval: 50 });
    });

    it('includes skills from the plain OneDrive/skills convention', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveSkillsDir = path.join(fakeHome, 'OneDrive', 'skills');
        fs.mkdirSync(path.join(oneDriveSkillsDir, 'plain-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveSkillsDir, 'plain-skill', 'SKILL.md'), '# plain-skill');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        expect(skills.find(s => s.name === 'plain-skill')?.folderPath).toBe(oneDriveSkillsDir);
    });

    it('includes skills from macOS CloudStorage OneDrive/skills', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const cloudSkillsDir = path.join(
            fakeHome, 'Library', 'CloudStorage', 'OneDrive-Personal', 'skills',
        );
        fs.mkdirSync(path.join(cloudSkillsDir, 'google-flights'), { recursive: true });
        fs.writeFileSync(path.join(cloudSkillsDir, 'google-flights', 'SKILL.md'), '# google-flights');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        expect(skills.find(s => s.name === 'google-flights')?.folderPath).toBe(cloudSkillsDir);
    });

    it('loads both conventions and keeps .github/skills first on name collisions', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const githubSkillsDir = path.join(fakeHome, 'OneDrive', '.github', 'skills');
        const plainSkillsDir = path.join(fakeHome, 'OneDrive', 'skills');
        for (const [dir, description] of [[githubSkillsDir, 'github version'], [plainSkillsDir, 'plain version']] as const) {
            fs.mkdirSync(path.join(dir, 'shared-skill'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'shared-skill', 'SKILL.md'), `---\ndescription: ${description}\n---`);
        }
        fs.mkdirSync(path.join(plainSkillsDir, 'plain-only'), { recursive: true });
        fs.writeFileSync(path.join(plainSkillsDir, 'plain-only', 'SKILL.md'), '# plain-only');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        expect(skills.find(s => s.name === 'shared-skill')?.description).toBe('github version');
        expect(skills.find(s => s.name === 'plain-only')).toBeDefined();
        expect(skills.filter(s => s.name === 'shared-skill')).toHaveLength(1);
    });

    it('honors autoDetectDefaultFolders false without disabling configured folders', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveSkillsDir = path.join(fakeHome, 'OneDrive', 'skills');
        fs.mkdirSync(path.join(oneDriveSkillsDir, 'auto-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveSkillsDir, 'auto-skill', 'SKILL.md'), '# auto-skill');
        const configuredDir = path.join(tmpDir, 'configured');
        fs.mkdirSync(path.join(configuredDir, 'configured-skill'), { recursive: true });
        fs.writeFileSync(path.join(configuredDir, 'configured-skill', 'SKILL.md'), '# configured-skill');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store, {
            globalExtraFolders: [configuredDir],
            autoDetectDefaultFolders: false,
        });

        expect(skills.some(s => s.name === 'auto-skill')).toBe(false);
        expect(skills.find(s => s.name === 'configured-skill')?.source).toBe('global-extra-folder');
    });

    it('includes skills from OneDrive - Microsoft/.github/skills', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveMsSkillsDir = path.join(fakeHome, 'OneDrive - Microsoft', '.github', 'skills');
        fs.mkdirSync(path.join(oneDriveMsSkillsDir, 'ms-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveMsSkillsDir, 'ms-skill', 'SKILL.md'), '---\ndescription: MS OneDrive skill\n---\n# ms-skill');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        const msSkill = skills.find(s => s.name === 'ms-skill');
        expect(msSkill).toBeDefined();
        expect(msSkill!.source).toBe('extra-folder');
        expect(msSkill!.folderPath).toBe(oneDriveMsSkillsDir);
    });

    it('includes skills from both OneDrive variants when both exist', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveDir = path.join(fakeHome, 'OneDrive', '.github', 'skills');
        const oneDriveMsDir = path.join(fakeHome, 'OneDrive - Microsoft', '.github', 'skills');
        fs.mkdirSync(path.join(oneDriveDir, 'skill-a'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveDir, 'skill-a', 'SKILL.md'), '# skill-a');
        fs.mkdirSync(path.join(oneDriveMsDir, 'skill-b'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveMsDir, 'skill-b', 'SKILL.md'), '# skill-b');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        const names = skills.map(s => s.name);
        expect(names).toContain('skill-a');
        expect(names).toContain('skill-b');
    });

    it('skips OneDrive directories that do not exist', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        fs.mkdirSync(fakeHome, { recursive: true });
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        // Should not error and return empty (or only local/global)
        expect(skills).toEqual([]);
    });

    it('local repo skills take precedence over OneDrive skills with same name', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveDir = path.join(fakeHome, 'OneDrive', '.github', 'skills');
        fs.mkdirSync(path.join(oneDriveDir, 'shared-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveDir, 'shared-skill', 'SKILL.md'), '---\ndescription: onedrive version\n---');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        // Create local skill with same name
        const localSkillsDir = path.join(workspaceDir, '.github', 'skills');
        fs.mkdirSync(path.join(localSkillsDir, 'shared-skill'), { recursive: true });
        fs.writeFileSync(path.join(localSkillsDir, 'shared-skill', 'SKILL.md'), '---\ndescription: local version\n---');

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        const shared = skills.find(s => s.name === 'shared-skill');
        expect(shared).toBeDefined();
        expect(shared!.source).toBe('repo');
        expect(shared!.description).toBe('local version');
    });

    it('global skills take precedence over OneDrive skills with same name', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveDir = path.join(fakeHome, 'OneDrive', '.github', 'skills');
        fs.mkdirSync(path.join(oneDriveDir, 'shared-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveDir, 'shared-skill', 'SKILL.md'), '---\ndescription: onedrive version\n---');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        // Create global skill with same name
        const dataDir = path.join(tmpDir, 'data');
        const globalSkillsDir = path.join(dataDir, 'skills');
        fs.mkdirSync(path.join(globalSkillsDir, 'shared-skill'), { recursive: true });
        fs.writeFileSync(path.join(globalSkillsDir, 'shared-skill', 'SKILL.md'), '---\ndescription: global version\n---');

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, dataDir, store);

        const shared = skills.find(s => s.name === 'shared-skill');
        expect(shared).toBeDefined();
        expect(shared!.source).toBe('global');
        expect(shared!.description).toBe('global version');
    });

    it('extra-folder skills take precedence over OneDrive skills with same name', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        const oneDriveDir = path.join(fakeHome, 'OneDrive', '.github', 'skills');
        fs.mkdirSync(path.join(oneDriveDir, 'shared-skill'), { recursive: true });
        fs.writeFileSync(path.join(oneDriveDir, 'shared-skill', 'SKILL.md'), '---\ndescription: onedrive version\n---');
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        // Create extra-folder skill with same name
        const extraDir = path.join(tmpDir, 'extra');
        fs.mkdirSync(path.join(extraDir, 'shared-skill'), { recursive: true });
        fs.writeFileSync(path.join(extraDir, 'shared-skill', 'SKILL.md'), '---\ndescription: extra version\n---');

        store.getWorkspaces = vi.fn(async () => [{
            id: workspaceId,
            name: 'Test',
            rootPath: workspaceDir,
            extraSkillFolders: [extraDir],
        } as WorkspaceInfo]);

        const ws: WorkspaceInfo = { id: workspaceId, name: 'Test', rootPath: workspaceDir, extraSkillFolders: [extraDir] } as WorkspaceInfo;
        const skills = await loadSkillsForWorkspace(ws, undefined, store);

        const shared = skills.find(s => s.name === 'shared-skill');
        expect(shared).toBeDefined();
        expect(shared!.source).toBe('extra-folder');
        expect(shared!.description).toBe('extra version');
    });

    it('discovers skills under both conventional roots of a manually added container', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        fs.mkdirSync(fakeHome, { recursive: true });
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const container = path.join(tmpDir, 'manual-container');
        const githubSkillsDir = path.join(container, '.github', 'skills');
        const plainSkillsDir = path.join(container, 'skills');
        fs.mkdirSync(path.join(githubSkillsDir, 'github-skill', 'references'), { recursive: true });
        fs.writeFileSync(path.join(githubSkillsDir, 'github-skill', 'SKILL.md'), '# github-skill');
        fs.writeFileSync(path.join(githubSkillsDir, 'github-skill', 'references', 'guide.md'), 'nested guide');
        fs.mkdirSync(path.join(plainSkillsDir, 'plain-skill'), { recursive: true });
        fs.writeFileSync(path.join(plainSkillsDir, 'plain-skill', 'SKILL.md'), '# plain-skill');

        const ws: WorkspaceInfo = {
            id: workspaceId,
            name: 'Test',
            rootPath: workspaceDir,
            extraSkillFolders: [container],
        } as WorkspaceInfo;
        store.getWorkspaces = vi.fn(async () => [ws]);

        const skills = await loadSkillsForWorkspace(ws, undefined, store);
        const githubSkill = skills.find(s => s.name === 'github-skill');
        const plainSkill = skills.find(s => s.name === 'plain-skill');

        expect(githubSkill?.folderPath).toBe(githubSkillsDir);
        expect(plainSkill?.folderPath).toBe(plainSkillsDir);
        expect(fs.readFileSync(
            path.join(githubSkill!.folderPath!, githubSkill!.name, 'references', 'guide.md'),
            'utf-8',
        )).toBe('nested guide');
    });

    it('keeps a manually added base skill root first and de-duplicates nested collisions', async () => {
        const fakeHome = path.join(tmpDir, 'home');
        fs.mkdirSync(fakeHome, { recursive: true });
        vi.mocked(os.homedir).mockReturnValue(fakeHome);

        const container = path.join(tmpDir, 'manual-root');
        const nestedRoot = path.join(container, '.github', 'skills');
        fs.mkdirSync(path.join(container, 'shared-skill'), { recursive: true });
        fs.writeFileSync(
            path.join(container, 'shared-skill', 'SKILL.md'),
            '---\ndescription: base version\n---\n# shared-skill',
        );
        fs.mkdirSync(path.join(nestedRoot, 'shared-skill'), { recursive: true });
        fs.writeFileSync(
            path.join(nestedRoot, 'shared-skill', 'SKILL.md'),
            '---\ndescription: nested version\n---\n# shared-skill',
        );

        const ws: WorkspaceInfo = {
            id: workspaceId,
            name: 'Test',
            rootPath: workspaceDir,
            extraSkillFolders: [container],
        } as WorkspaceInfo;
        store.getWorkspaces = vi.fn(async () => [ws]);

        const skills = await loadSkillsForWorkspace(ws, undefined, store);
        const sharedSkills = skills.filter(s => s.name === 'shared-skill');

        expect(sharedSkills).toHaveLength(1);
        expect(sharedSkills[0].description).toBe('base version');
        expect(sharedSkills[0].folderPath).toBe(container);
    });
});
