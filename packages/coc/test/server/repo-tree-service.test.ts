import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as childProcess from 'child_process';
import { loadNativeRepoFiles } from '@plusplusoneplusplus/coc-native';
import type { NativeRepoFiles } from '@plusplusoneplusplus/coc-native';
import { clearRepoGitInfoCache } from '@plusplusoneplusplus/coc-native';
import { RepoTreeService } from '../../src/server/repos/tree-service';

// The addon is mandatory, so there is no JavaScript lane to inject `null` for.
// Unguarded: a missing binary should fail this module at import.
const NATIVE = loadNativeRepoFiles();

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

describe('RepoTreeService.listDirectory', () => {
    it('sorts directories before files, then alphabetically', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'z-file.txt'), '');
        fs.mkdirSync(path.join(repoDir, 'a-dir'));
        fs.writeFileSync(path.join(repoDir, 'm-file.ts'), '');
        fs.mkdirSync(path.join(repoDir, 'b-dir'));

        const result = await service.listDirectory(REPO_ID, '.');
        const names = result.entries.map(e => e.name);
        expect(names).toEqual(['a-dir', 'b-dir', 'm-file.ts', 'z-file.txt']);
    });

    it('populates path field relative to repo root', async () => {
        seedDefaultRepo();
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), '');

        const result = await service.listDirectory(REPO_ID, 'src');
        const entry = result.entries.find(e => e.name === 'index.ts')!;
        expect(entry.path).toBe('src/index.ts');
    });

    it('throws for paths outside repo root (traversal guard)', async () => {
        seedDefaultRepo();
        await expect(service.listDirectory(REPO_ID, '../../../etc')).rejects.toThrow(
            /path traversal detected/i,
        );
    });

    it('throws for non-existent relative path', async () => {
        seedDefaultRepo();
        await expect(service.listDirectory(REPO_ID, 'no-such-dir')).rejects.toThrow(
            /does not exist/i,
        );
    });

    it('truncates when entries exceed maxEntries', async () => {
        seedDefaultRepo();
        for (let i = 0; i < 10; i++) {
            fs.writeFileSync(path.join(repoDir, `file-${String(i).padStart(2, '0')}.txt`), '');
        }
        const smallService = new RepoTreeService(dataDir, { maxEntries: 3 });
        const result = await smallService.listDirectory(REPO_ID, '.');
        expect(result.entries).toHaveLength(3);
        expect(result.truncated).toBe(true);
    });
});

describe('RepoTreeService.listRepos', () => {
    it('returns repos from workspaces.json', async () => {
        fs.mkdirSync(repoDir, { recursive: true });
        if (isGitAvailable()) {
            initGitRepo(repoDir);
            fs.writeFileSync(path.join(repoDir, 'init.txt'), 'init');
            childProcess.execSync('git add .', { cwd: repoDir, stdio: 'pipe' });
            childProcess.execSync('git commit -m "init"', { cwd: repoDir, stdio: 'pipe' });
        }
        seedWorkspacesJson([{ id: REPO_ID, name: REPO_NAME, rootPath: repoDir }]);

        const repos = await service.listRepos();
        expect(repos).toHaveLength(1);
        expect(repos[0].id).toBe(REPO_ID);
        expect(repos[0].name).toBe(REPO_NAME);
        expect(repos[0].localPath).toBe(repoDir);
        if (isGitAvailable()) {
            expect(repos[0].headSha).toBeTruthy();
        }
    });

    it('returns empty array when workspaces.json is missing', async () => {
        const repos = await service.listRepos();
        expect(repos).toEqual([]);
    });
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
        const svc = new RepoTreeService(dataDir, undefined, store as never);
        expect(await svc.resolveRepoRoot(REPO_ID)).toBe(repoDir);
    });
});

describe('file-tree operations avoid the git-spawning resolver', () => {
    // resolveRepo runs `git rev-parse` + `git remote get-url` (two subprocesses,
    // 5s timeout each). None of the file-tree paths need that metadata, so a
    // regression here would put subprocess spawns back on every keystroke.
    function spyOnResolveRepo(svc: RepoTreeService): () => number {
        let calls = 0;
        const original = svc.resolveRepo.bind(svc);
        svc.resolveRepo = async (repoId: string) => {
            calls++;
            return original(repoId);
        };
        return () => calls;
    }

    it('searchFiles never calls resolveRepo', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'index.ts'), 'x');
        const calls = spyOnResolveRepo(service);

        await service.searchFiles(REPO_ID, 'index');
        expect(calls()).toBe(0);
    });

    it('listFilesRecursive never calls resolveRepo', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'a.ts'), 'x');
        const calls = spyOnResolveRepo(service);

        await service.listFilesRecursive(REPO_ID, '.');
        expect(calls()).toBe(0);
    });

    it('listDirectory never calls resolveRepo', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'a.ts'), 'x');
        const calls = spyOnResolveRepo(service);

        await service.listDirectory(REPO_ID, '.');
        expect(calls()).toBe(0);
    });

    it('readBlob and writeBlob never call resolveRepo', async () => {
        seedDefaultRepo();
        const calls = spyOnResolveRepo(service);

        await service.writeBlob(REPO_ID, 'written.txt', 'hi');
        await service.readBlob(REPO_ID, 'written.txt');
        expect(calls()).toBe(0);
    });

    it('still reports unknown repos through the cheap resolver', async () => {
        seedDefaultRepo();
        await expect(service.listDirectory('nope', '.')).rejects.toThrow(/repo not found/i);
        await expect(service.readBlob('nope', 'a.txt')).rejects.toThrow(/repo not found/i);
        await expect(service.writeBlob('nope', 'a.txt', 'x')).rejects.toThrow(/repo not found/i);
    });
});

describe('RepoTreeService whole-repo file list warmth', () => {
    it('rebuilds both index variants when a workspace root changes without affecting other repos', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'old.ts'), 'old');
        const newRoot = path.join(tmpDir, 'new-root');
        const otherRoot = path.join(tmpDir, 'other-root');
        fs.mkdirSync(newRoot);
        fs.mkdirSync(otherRoot);
        fs.writeFileSync(path.join(newRoot, 'new.ts'), 'new');
        fs.writeFileSync(path.join(otherRoot, 'other.ts'), 'other');
        const workspaces = [
            { id: REPO_ID, name: REPO_NAME, rootPath: repoDir },
            { id: 'other-id', name: 'other', rootPath: otherRoot },
        ];
        seedWorkspacesJson(workspaces);
        const svc = newService();
        for (const showIgnored of [false, true]) {
            expect((await svc.listFilesRecursive(REPO_ID, '.', { showIgnored })).files).toEqual(['old.ts']);
            expect((await svc.listFilesRecursive('other-id', '.', { showIgnored })).files).toEqual(['other.ts']);
        }

        workspaces[0].rootPath = newRoot;
        seedWorkspacesJson(workspaces);
        // An unrelated repo keeps its warm snapshot while the moved repo rebuilds.
        fs.writeFileSync(path.join(otherRoot, 'later.ts'), 'later');
        for (const showIgnored of [false, true]) {
            expect((await svc.listFilesRecursive(REPO_ID, '.', { showIgnored })).files).toEqual(['new.ts']);
            expect((await svc.searchFiles(REPO_ID, 'old', { showIgnored })).results).toEqual([]);
            expect((await svc.searchFiles(REPO_ID, 'new', { showIgnored })).results.map(r => r.path)).toEqual(['new.ts']);
            expect((await svc.listFilesRecursive('other-id', '.', { showIgnored })).files).toEqual(['other.ts']);
        }
    });

    /** Polls until `predicate` holds, so background refreshes need no fake timers. */
    async function waitFor(predicate: () => Promise<boolean>, label: string): Promise<void> {
        for (let i = 0; i < 100; i++) {
            if (await predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error(`Timed out waiting for: ${label}`);
    }

    function newService(options?: { fileListCacheTtlMs?: number }) {
        return new RepoTreeService(dataDir, {
            fileListCacheTtlMs: 60_000,
            ...options,
        });
    }

    it('serves a repeat listing from cache without picking up new files', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'first.ts'), 'x');
        const svc = newService();

        const initial = await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        expect(initial.files).toContain('first.ts');

        fs.writeFileSync(path.join(repoDir, 'second.ts'), 'x');
        const cached = await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        expect(cached.files).toContain('first.ts');
        expect(cached.files).not.toContain('second.ts');
    });

    // Invalidation re-walks the native index in the background rather than
    // dropping a cache entry, so the new file lands a refresh later, not on the
    // very next call.
    it('invalidateFileListCache forces a recompute', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'first.ts'), 'x');
        const svc = newService();

        await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        fs.writeFileSync(path.join(repoDir, 'second.ts'), 'x');
        svc.invalidateFileListCache(REPO_ID);

        await waitFor(
            async () => (await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true })).files.includes('second.ts'),
            'invalidation to observe second.ts',
        );
    });

    // coc-server writes a repo's files itself, then waits for this.
    it('refreshFileIndexes shows a file written elsewhere on the next call', async () => {
        seedDefaultRepo();
        const svc = newService();
        await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        fs.writeFileSync(path.join(repoDir, 'written.ts'), 'x');
        await svc.refreshFileIndexes(REPO_ID);
        expect((await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true })).files).toContain('written.ts');
        // A repo with no open handle has nothing to refresh.
        await expect(svc.refreshFileIndexes('no-such-repo')).resolves.toBeUndefined();
    });

    it('invalidateFileListCache() with no argument clears every repo', async () => {
        fs.mkdirSync(repoDir, { recursive: true });
        const otherDir = path.join(tmpDir, 'other');
        fs.mkdirSync(otherDir, { recursive: true });
        seedWorkspacesJson([
            { id: REPO_ID, name: REPO_NAME, rootPath: repoDir },
            { id: 'other-id', name: 'other', rootPath: otherDir },
        ]);
        fs.writeFileSync(path.join(repoDir, 'a.ts'), 'x');
        fs.writeFileSync(path.join(otherDir, 'b.ts'), 'x');
        const svc = newService();

        await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        await svc.listFilesRecursive('other-id', '.', { showIgnored: true });

        fs.writeFileSync(path.join(repoDir, 'a2.ts'), 'x');
        fs.writeFileSync(path.join(otherDir, 'b2.ts'), 'x');
        svc.invalidateFileListCache();

        await waitFor(
            async () => (await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true })).files.includes('a2.ts'),
            'invalidation to observe a2.ts',
        );
        await waitFor(
            async () => (await svc.listFilesRecursive('other-id', '.', { showIgnored: true })).files.includes('b2.ts'),
            'invalidation to observe b2.ts',
        );
    });

    it('scopes invalidation to the requested repo', async () => {
        fs.mkdirSync(repoDir, { recursive: true });
        const otherDir = path.join(tmpDir, 'other');
        fs.mkdirSync(otherDir, { recursive: true });
        seedWorkspacesJson([
            { id: REPO_ID, name: REPO_NAME, rootPath: repoDir },
            { id: 'other-id', name: 'other', rootPath: otherDir },
        ]);
        fs.writeFileSync(path.join(otherDir, 'b.ts'), 'x');
        const svc = newService();

        await svc.listFilesRecursive('other-id', '.', { showIgnored: true });
        fs.writeFileSync(path.join(otherDir, 'b2.ts'), 'x');
        svc.invalidateFileListCache(REPO_ID);

        const other = await svc.listFilesRecursive('other-id', '.', { showIgnored: true });
        expect(other.files).not.toContain('b2.ts');
    });

    it('serves a stale entry immediately and refreshes in the background', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'first.ts'), 'x');
        const svc = newService({ fileListCacheTtlMs: 0 });

        await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        fs.writeFileSync(path.join(repoDir, 'second.ts'), 'x');

        // The stale read returns the old list rather than blocking on a rescan.
        const stale = await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        expect(stale.files).not.toContain('second.ts');

        // The refresh it kicked off lands shortly after.
        await waitFor(
            async () => (await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true })).files.includes('second.ts'),
            'background refresh to observe second.ts',
        );
    });

    it('keeps index variants and repos apart', async () => {
        fs.mkdirSync(repoDir, { recursive: true });
        const otherDir = path.join(tmpDir, 'other');
        fs.mkdirSync(otherDir, { recursive: true });
        seedWorkspacesJson([
            { id: REPO_ID, name: REPO_NAME, rootPath: repoDir },
            { id: 'other-id', name: 'other', rootPath: otherDir },
        ]);
        if (isGitAvailable()) initGitRepo(repoDir);
        fs.writeFileSync(path.join(repoDir, '.gitignore'), 'ignored.ts\n');
        fs.writeFileSync(path.join(repoDir, 'ignored.ts'), 'x');
        fs.writeFileSync(path.join(otherDir, 'b.ts'), 'x');
        const svc = newService();

        const [hidden, shown, other] = await Promise.all([
            svc.listFilesRecursive(REPO_ID, '.', { showIgnored: false }),
            svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true }),
            svc.listFilesRecursive('other-id', '.', { showIgnored: true }),
        ]);
        expect(hidden.files).not.toContain('ignored.ts');
        expect(shown.files).toContain('ignored.ts');
        expect(other.files).toEqual(['b.ts']);

        await svc.writeBlob(REPO_ID, 'created.ts', 'x');
        fs.writeFileSync(path.join(otherDir, 'b2.ts'), 'x');
        expect((await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: false })).files).toContain('created.ts');
        expect((await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true })).files).toContain('created.ts');
        // The write refreshed its own repo only.
        expect((await svc.listFilesRecursive('other-id', '.', { showIgnored: true })).files).toEqual(['b.ts']);
    });
});

describe('RepoTreeService native handle lifecycle', () => {
    /** A service whose native handles are recorded, so a test can probe old ones. */
    function recordingService(store?: unknown) {
        const opened: Array<{ root: string; files: NativeRepoFiles }> = [];
        const svc = new RepoTreeService(dataDir, {
            fileListCacheTtlMs: 60_000,
            nativeRepoFiles: {
                openRepoFiles: (root, ttlMs) => {
                    const files = NATIVE.openRepoFiles(root, ttlMs);
                    opened.push({ root, files });
                    return files;
                },
            },
        }, store as never);
        return { svc, opened };
    }

    /** An in-memory registry with the store's workspace mutators. */
    function memoryStore(workspaces: Array<{ id: string; name: string; rootPath: string; remoteUrl?: string }>) {
        return {
            getWorkspaces: async () => workspaces,
            registerWorkspace: async (ws: (typeof workspaces)[number]) => {
                workspaces = [...workspaces.filter(w => w.id !== ws.id), ws];
            },
            updateWorkspace: async (id: string, updates: Partial<(typeof workspaces)[number]>) => {
                workspaces = workspaces.map(w => (w.id === id ? { ...w, ...updates } : w));
                return workspaces.find(w => w.id === id);
            },
            removeWorkspace: async (id: string) => {
                const before = workspaces.length;
                workspaces = workspaces.filter(w => w.id !== id);
                return workspaces.length < before;
            },
        };
    }

    const disposed = (files: NativeRepoFiles) =>
        expect(files.indexFiles({ showIgnored: true, maxEntries: 10 })).rejects.toThrow(/disposed/);

    it('opens a fresh handle when the registered root changes, so old files never leak', async () => {
        const oldRoot = path.join(tmpDir, 'old');
        const newRoot = path.join(tmpDir, 'new');
        fs.mkdirSync(oldRoot);
        fs.mkdirSync(newRoot);
        fs.writeFileSync(path.join(oldRoot, 'old.ts'), 'x');
        fs.writeFileSync(path.join(newRoot, 'new.ts'), 'x');
        const { svc, opened } = recordingService();

        seedWorkspacesJson([{ id: REPO_ID, name: REPO_NAME, rootPath: oldRoot }]);
        expect((await svc.searchFiles(REPO_ID, 'ts', { showIgnored: true })).results.map(r => r.path)).toEqual(['old.ts']);

        // No eviction hook ran: the live registry lookup alone must catch it.
        seedWorkspacesJson([{ id: REPO_ID, name: REPO_NAME, rootPath: newRoot }]);
        expect((await svc.searchFiles(REPO_ID, 'ts', { showIgnored: true })).results.map(r => r.path)).toEqual(['new.ts']);
        expect(opened.map(o => o.root)).toEqual([oldRoot, newRoot]);
        await disposed(opened[0].files);
    });

    it('disposes the handle of a workspace that is no longer registered', async () => {
        seedDefaultRepo();
        const { svc, opened } = recordingService();
        await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });

        seedWorkspacesJson([]);
        await expect(svc.searchFiles(REPO_ID, 'a')).rejects.toThrow(/repo not found/i);
        await disposed(opened[0].files);
    });

    it('evicts through the store on remove and root change, but not on unrelated updates', async () => {
        const otherDir = path.join(tmpDir, 'other');
        fs.mkdirSync(repoDir);
        fs.mkdirSync(otherDir);
        const store = memoryStore([
            { id: REPO_ID, name: REPO_NAME, rootPath: repoDir },
            { id: 'other-id', name: 'other', rootPath: otherDir },
        ]);
        const { svc, opened } = recordingService(store);
        svc.trackWorkspaces(store as never);
        await svc.listFilesRecursive(REPO_ID, '.');
        await svc.listFilesRecursive('other-id', '.');
        const [repo, other] = opened.map(o => o.files);

        await store.updateWorkspace(REPO_ID, { remoteUrl: 'https://example.com/r.git' });
        await expect(repo.indexFiles({ showIgnored: false, maxEntries: 10 })).resolves.toBeDefined();

        await store.updateWorkspace(REPO_ID, { rootPath: otherDir });
        await disposed(repo);
        await store.removeWorkspace('other-id');
        await disposed(other);
    });

    it('disposes every handle on shutdown', async () => {
        seedDefaultRepo();
        const { svc, opened } = recordingService();
        await svc.listFilesRecursive(REPO_ID, '.');
        svc.dispose();
        await disposed(opened[0].files);
        // A later request opens a fresh handle rather than reviving the old one.
        await expect(svc.listFilesRecursive(REPO_ID, '.')).resolves.toBeDefined();
        expect(opened).toHaveLength(2);
    });
});

describe('RepoTreeService whole-repo file list cap', () => {
    it('honours an explicit maxEntries for the whole-repo list', async () => {
        seedDefaultRepo();
        for (let i = 0; i < 10; i++) {
            fs.writeFileSync(path.join(repoDir, `file${i}.ts`), 'x');
        }
        const svc = new RepoTreeService(dataDir, { maxEntries: 3 });
        const result = await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        expect(result.files.length).toBe(3);
        expect(result.truncated).toBe(true);
    });

    it('honours an explicit fileListMaxEntries over maxEntries', async () => {
        seedDefaultRepo();
        for (let i = 0; i < 10; i++) {
            fs.writeFileSync(path.join(repoDir, `file${i}.ts`), 'x');
        }
        const svc = new RepoTreeService(dataDir, { maxEntries: 3, fileListMaxEntries: 8 });
        const result = await svc.listFilesRecursive(REPO_ID, '.', { showIgnored: true });
        expect(result.files.length).toBe(8);
        expect(result.truncated).toBe(true);
    });
});

describe('RepoTreeService.readBlob', () => {
    // Assert on messages and lengths only: a multi-MB diff in a failure report
    // stalls GitHub's log processing for tens of minutes.
    const readError = (relative: string) =>
        service.readBlob(REPO_ID, relative).then(() => 'resolved', (error: Error) => error.message);

    it('reads source text over 1 MB and throws above 10 MB', async () => {
        seedDefaultRepo();
        const text = 'a'.repeat(1024 * 1024 + 1);
        fs.writeFileSync(path.join(repoDir, 'large.txt'), text);
        const blob = await service.readBlob(REPO_ID, 'large.txt');
        expect(blob.encoding).toBe('utf-8');
        expect(blob.content.length).toBe(text.length);
        expect(blob.content === text).toBe(true);

        fs.writeFileSync(path.join(repoDir, 'huge.txt'), Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));
        expect(await readError('huge.txt')).toMatch(/exceeds maximum size of 10485760 bytes/i);
    });

    it('throws for path traversal', async () => {
        seedDefaultRepo();
        await expect(service.readBlob(REPO_ID, '../outside')).rejects.toThrow(
            /path traversal detected/i,
        );
    });
});

describe('RepoTreeService.writeBlob', () => {
    it('creates parent directories if needed', async () => {
        seedDefaultRepo();

        await service.writeBlob(REPO_ID, 'deep/nested/dir/file.ts', 'content');

        const written = fs.readFileSync(path.join(repoDir, 'deep', 'nested', 'dir', 'file.ts'), 'utf-8');
        expect(written).toBe('content');
    });

    it('throws for path traversal', async () => {
        seedDefaultRepo();
        await expect(service.writeBlob(REPO_ID, '../outside.txt', 'evil')).rejects.toThrow(
            /path traversal detected/i,
        );
    });
});

describe('RepoTreeService.listDirectory — gitignore integration', () => {
    const gitAvailable = isGitAvailable();

    it('filters gitignored entries by default', async () => {
        if (!gitAvailable) return;

        seedDefaultRepo();
        initGitRepo(repoDir);
        fs.writeFileSync(path.join(repoDir, '.gitignore'), 'dist/\n');
        fs.mkdirSync(path.join(repoDir, 'dist'));
        fs.writeFileSync(path.join(repoDir, 'dist', 'bundle.js'), '');
        fs.mkdirSync(path.join(repoDir, 'src'));
        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), '');

        const result = await service.listDirectory(REPO_ID, '.');
        const names = result.entries.map(e => e.name);
        expect(names).not.toContain('dist');
        expect(names).toContain('src');
        expect(names).toContain('.gitignore');
    });

    it('includes all entries when showIgnored is true', async () => {
        if (!gitAvailable) return;

        seedDefaultRepo();
        initGitRepo(repoDir);
        fs.writeFileSync(path.join(repoDir, '.gitignore'), 'dist/\n');
        fs.mkdirSync(path.join(repoDir, 'dist'));
        fs.writeFileSync(path.join(repoDir, 'dist', 'bundle.js'), '');
        fs.mkdirSync(path.join(repoDir, 'src'));

        const result = await service.listDirectory(REPO_ID, '.', { showIgnored: true });
        const names = result.entries.map(e => e.name);
        expect(names).toContain('dist');
        expect(names).toContain('src');
    });
});

describe('RepoTreeService.listFilesRecursive — native subtree ignore policy', () => {
    it('filters gitignored files in a native subtree walk', async () => {
        if (!isGitAvailable()) return;

        seedDefaultRepo();
        initGitRepo(repoDir);
        fs.writeFileSync(path.join(repoDir, '.gitignore'), '*.log\n');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), '');
        fs.writeFileSync(path.join(repoDir, 'src', 'debug.log'), 'log');

        // A subdirectory listing uses the native subtree walker.
        const result = await service.listFilesRecursive(REPO_ID, 'src');
        expect(result.files).toContain('src/index.ts');
        expect(result.files).not.toContain('src/debug.log');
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

describe('RepoTreeService.listFilesRecursive', () => {
    it('returns sorted files alphabetically', async () => {
        seedDefaultRepo();
        fs.writeFileSync(path.join(repoDir, 'z.txt'), '');
        fs.writeFileSync(path.join(repoDir, 'a.txt'), '');
        fs.writeFileSync(path.join(repoDir, 'm.txt'), '');

        const result = await service.listFilesRecursive(REPO_ID, '.');
        expect(result.files).toEqual(['a.txt', 'm.txt', 'z.txt']);
    });

    it('throws for path traversal', async () => {
        seedDefaultRepo();
        await expect(service.listFilesRecursive(REPO_ID, '../../../etc')).rejects.toThrow(/path traversal detected/i);
    });

    it('returns empty array for empty directory', async () => {
        seedDefaultRepo();
        const result = await service.listFilesRecursive(REPO_ID, '.');
        expect(result.files).toEqual([]);
        expect(result.truncated).toBe(false);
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
        const svc = new RepoTreeService(dataDir, undefined, fakeStore);
        // Should find the store repo, not the disk one
        const storeRepo = await svc.resolveRepo(REPO_ID);
        expect(storeRepo).toBeDefined();
        const diskRepo = await svc.resolveRepo('disk-id');
        expect(diskRepo).toBeUndefined();
    });
});
