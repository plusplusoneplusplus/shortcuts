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

import { loadSkillsForWorkspace, skillCache } from '../../src/server/skills/skill-handler';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { WorkspaceInfo } from '@plusplusoneplusplus/forge';

describe('loadSkillsForWorkspace — OneDrive skill directories', () => {
    let tmpDir: string;
    let workspaceDir: string;
    let store: ReturnType<typeof createMockProcessStore>;
    const workspaceId = 'ws-onedrive-test';

    beforeEach(() => {
        skillCache.clear();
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
});
