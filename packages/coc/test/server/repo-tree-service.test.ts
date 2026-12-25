import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as childProcess from 'child_process';
import { clearRepoGitInfoCache } from '@plusplusoneplusplus/coc-native';
import { RepoTreeService } from '../../src/server/repos/tree-service';

let tmpDir: string;
let dataDir: string;
let repoDir: string;
let service: RepoTreeService;

const REPO_ID = 'test-repo-id';
const REPO_NAME = 'test-repo';

function seedWorkspacesJson(workspaces: Array<{ id: string; name: string; rootPath: string; remoteUrl?: string }>) {
    fs.writeFileSync(
        path.join(dataDir, 'workspaces.json'),
        JSON.stringify(workspaces, null, 2),
        'utf-8',
    );
}

function seedDefaultRepo() {
    fs.mkdirSync(repoDir, { recursive: true });
    seedWorkspacesJson([{ id: REPO_ID, name: REPO_NAME, rootPath: repoDir }]);
}

function isGitAvailable(): boolean {
    try {
        childProcess.execSync('git --version', { stdio: 'pipe' });
        return true;
    } catch {
        return false;
    }
}

function initGitRepo(dir: string): void {
    childProcess.execSync('git init', { cwd: dir, stdio: 'pipe' });
    childProcess.execSync('git config user.email "test@test.com"', { cwd: dir, stdio: 'pipe' });
    childProcess.execSync('git config user.name "Test"', { cwd: dir, stdio: 'pipe' });
}

beforeEach(() => {
    clearRepoGitInfoCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-tree-test-'));
    dataDir = path.join(tmpDir, 'data');
    repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    service = new RepoTreeService(dataDir);
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('RepoTreeService.resolveRepo', () => {
    it('returns RepoInfo for known repoId', async () => {
        fs.mkdirSync(repoDir, { recursive: true });
        seedWorkspacesJson([{ id: REPO_ID, name: REPO_NAME, rootPath: repoDir }]);

        const repo = await service.resolveRepo(REPO_ID);
        expect(repo).toBeDefined();
        expect(repo!.id).toBe(REPO_ID);
        expect(repo!.name).toBe(REPO_NAME);
        expect(repo!.localPath).toBe(repoDir);
    });

    it('returns undefined for unknown repoId', async () => {
        seedWorkspacesJson([{ id: REPO_ID, name: REPO_NAME, rootPath: repoDir }]);
        const repo = await service.resolveRepo('nonexistent');
        expect(repo).toBeUndefined();
    });
});

describe('RepoTreeService.resolveRepoRoot', () => {
    it('returns the root path for a known repoId', async () => {
        seedDefaultRepo();
        expect(await service.resolveRepoRoot(REPO_ID)).toBe(repoDir);
    });

    it('returns undefined for an unknown repoId', async () => {
        seedDefaultRepo();
        expect(await service.resolveRepoRoot('nonexistent')).toBeUndefined();
    });

    it('resolves from the ProcessStore when workspaces.json is absent', async () => {
        fs.mkdirSync(repoDir, { recursive: true });
        const store = {
            getWorkspaces: async () => [{ id: REPO_ID, name: REPO_NAME, rootPath: repoDir }],
        };
        const svc = new RepoTreeService(dataDir, store as never);
        expect(await svc.resolveRepoRoot(REPO_ID)).toBe(repoDir);
    });
});

describe('RepoTreeService.toRepoInfo', () => {
    it('reads the origin remote and lets WorkspaceInfo.remoteUrl override it', async () => {
        if (!isGitAvailable()) return;

        const gitDir = path.join(tmpDir, 'git-remote');
        fs.mkdirSync(gitDir, { recursive: true });
        initGitRepo(gitDir);
        childProcess.execSync('git remote add origin https://example.com/origin.git', { cwd: gitDir, stdio: 'pipe' });

        const fromGit = await RepoTreeService.toRepoInfo({ id: 'r', name: 'r', rootPath: gitDir });
        expect(fromGit.remoteUrl).toBe('https://example.com/origin.git');
        // No commit yet: HEAD does not resolve, so headSha falls back to ''.
        expect(fromGit.headSha).toBe('');

        const overridden = await RepoTreeService.toRepoInfo({ id: 'r', name: 'r', rootPath: gitDir, remoteUrl: 'https://example.com/ws.git' });
        expect(overridden.remoteUrl).toBe('https://example.com/ws.git');
    });
});

describe('RepoTreeService with ProcessStore', () => {
    it('store takes priority over workspaces.json on disk', async () => {
        // Even if workspaces.json exists, the store should be used when provided.
        fs.mkdirSync(repoDir, { recursive: true });
        seedWorkspacesJson([{ id: 'disk-id', name: 'disk-repo', rootPath: repoDir }]);
        const fakeStore = {
            getWorkspaces: async () => [
                { id: REPO_ID, name: REPO_NAME, rootPath: repoDir },
            ],
        } as any;
        const svc = new RepoTreeService(dataDir, fakeStore);
        // Should find the store repo, not the disk one
        const storeRepo = await svc.resolveRepo(REPO_ID);
        expect(storeRepo).toBeDefined();
        const diskRepo = await svc.resolveRepo('disk-id');
        expect(diskRepo).toBeUndefined();
    });
});
