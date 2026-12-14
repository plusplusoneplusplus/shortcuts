/**
 * Tests for the git commit API routes:
 * - GET /api/workspaces/:id/git/commits
 * - GET /api/workspaces/:id/git/commits/:hash/files
 * - GET /api/workspaces/:id/git/commits/:hash/diff
 * - GET /api/workspaces/:id/git/commits/:hash/files/:filePath/diff
 * - GET /api/workspaces/:id/git/commits/:hash/files/:filePath/content
 *
 * Uses mocked forge execGitAsync via vi.mock to avoid actual git calls.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';
import { gitCache } from '../../src/server/git/git-cache';
import { gitInfoCache } from '../../src/server/git/git-info-cache';
import { hostRepoPath } from '../helpers/host-repo-path';
import { registerGitInfoRpcRoutes } from './helpers/git-info-rpc';

// ============================================================================
// Mock forge git exec and child_process
// ============================================================================

const mockExecSync = vi.fn();
const mockExecFileSync = vi.fn();
const mockForgeExecGit = vi.fn();
vi.mock('child_process', function () { return ({
    execSync: (...args: any[]) => mockExecSync(...args),
    execFileSync: (...args: any[]) => mockExecFileSync(...args),
}); });

// The commit-files route reads the addon capability rather than building
// `diff-tree` argv, so the seam the test drives is the capability's return
// shape — not a command line and not the text it would have printed.
const mockGitCommitFiles = vi.fn();
const mockGitFileContentAtCommit = vi.fn();
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        loadNativeGit: () => ({
            gitCommitFiles: (...args: any[]) => mockGitCommitFiles(...args),
            gitFileContentAtCommit: (...args: any[]) => mockGitFileContentAtCommit(...args),
        }),
    };
});

// ============================================================================
// Mock BranchService and GitRangeService
// ============================================================================

const mockGetBranchStatus = vi.fn();
const mockGetRepositoryStatus = vi.fn();
const mockHasUncommittedChanges = vi.fn();
const mockGetCurrentBranch = vi.fn();
const mockExportCommitPatch = vi.fn();
const mockExportCommitPatches = vi.fn();
const mockApplyCommitPatch = vi.fn();
const mockGetRepoState = vi.fn();
const mockBroadcastGitChanged = vi.fn();

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        loadGitHistory: async (root: string, options: import('@plusplusoneplusplus/coc-native').NativeGitLogOptions, rev?: string) => {
            const { loadNativeGit } = await vi.importActual<typeof import('@plusplusoneplusplus/coc-native')>('@plusplusoneplusplus/coc-native');
            const native = loadNativeGit();
            const raw: string = await mockForgeExecGit(native.prepareGitHistory(options, rev), root, {});
            // Fixtures use the REST-only format; native DTOs reserve two display fields.
            const supplied = raw.split('\0').map(entry => {
                const fields = entry.split('\n');
                if (fields.length < 7) return entry;
                fields.splice(7, 0, '', '');
                return fields.join('\n');
            }).join('\0');
            return native.processGitHistory(supplied);
        },
        loadCommitFiles: async (root: string, commit: string, timeout: number) =>
            (await mockGitCommitFiles(root, commit, { timeout })).files,
        loadCommitShowPatch: async (root: string, commit: string, file?: string, options?: { contextLines?: number; maxLines?: number }) => {
            const { loadNativeGit } = await vi.importActual<typeof import('@plusplusoneplusplus/coc-native')>('@plusplusoneplusplus/coc-native');
            const native = loadNativeGit();
            const args = await native.prepareGitRevisionPatch('show', commit, undefined, file, options?.contextLines);
            return native.processGitPatch(await mockForgeExecGit(args, root, {}), options?.maxLines);
        },
        BranchService: vi.fn().mockImplementation(function () { return ({
            getBranchStatus: vi.fn(async (...args: any[]) => mockGetBranchStatus(...args)),
            getRepositoryStatus: vi.fn(async (...args: any[]) => mockGetRepositoryStatus(...args)),
            hasUncommittedChanges: vi.fn(async (...args: any[]) => mockHasUncommittedChanges(...args)),
            exportCommitPatch: vi.fn(async (...args: any[]) => mockExportCommitPatch(...args)),
            exportCommitPatches: vi.fn(async (...args: any[]) => mockExportCommitPatches(...args)),
            applyCommitPatch: vi.fn(async (...args: any[]) => mockApplyCommitPatch(...args)),
            getRepoState: vi.fn((...args: any[]) => mockGetRepoState(...args)),
        }); }),
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            getCurrentBranch: vi.fn(async (...args: any[]) => mockGetCurrentBranch(...args)),
            detectCommitRange: vi.fn(),
        }); }),
        detectRemoteUrl: vi.fn(async () => undefined),
        execGit: (...args: any[]) => mockForgeExecGit(...args),
        // execGitArgsAsync / readGitFileAtCommit now delegate to forge execGitAsync.
        execGitAsync: async (...args: any[]) => mockForgeExecGit(...args),
    };
});

// ============================================================================
// Test Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json: () => any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyStr = Buffer.concat(chunks).toString('utf-8');
                    resolve({
                        status: res.statusCode || 0,
                        body: bodyStr,
                        json: () => JSON.parse(bodyStr),
                    });
                });
            },
        );
        req.on('error', reject);
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Git API endpoints', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-git-test';
    const WORKSPACE_ROOT = hostRepoPath('test', 'repo');

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-api-test-'));
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Test Repo', rootPath: WORKSPACE_ROOT, remoteUrl: 'https://token@example.com/org/repo.git', isGitRepo: true },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store, undefined, tmpDir, () => ({ broadcastGitChanged: mockBroadcastGitChanged }) as any);
        registerGitInfoRpcRoutes(routes, { store, dataDir: tmpDir });
        const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        mockExecSync.mockReset();
        mockExecFileSync.mockReset();
        mockGetBranchStatus.mockReset();
        mockGetRepositoryStatus.mockReset();
        mockHasUncommittedChanges.mockReset();
        mockGetCurrentBranch.mockReset();
        mockExportCommitPatch.mockReset();
        mockExportCommitPatches.mockReset();
        mockApplyCommitPatch.mockReset();
        mockGetRepoState.mockReset();
        mockBroadcastGitChanged.mockReset();
        // Sensible defaults
        mockHasUncommittedChanges.mockReturnValue(false);
        mockGetCurrentBranch.mockReturnValue('main');
        mockGetBranchStatus.mockReturnValue({ name: 'main', isDetached: false, ahead: 0, behind: 0, hasUncommittedChanges: false });
        mockGetRepositoryStatus.mockReturnValue({ branch: 'main', isDetached: false, dirty: false, ahead: 0, behind: 0, unborn: false });
        mockGetRepoState.mockReturnValue({ operation: 'none', conflictFiles: [] });
        gitCache.clear();
        gitInfoCache.clear();
        mockForgeExecGit.mockReset();
        mockForgeExecGit.mockReturnValue('');
        mockGitCommitFiles.mockReset();
        mockGitCommitFiles.mockResolvedValue({ parentHash: '', files: [] });
        mockGitFileContentAtCommit.mockReset();
        mockGitFileContentAtCommit.mockResolvedValue(null);
    });

    const base = () => `http://127.0.0.1:${port}`;

    // ========================================================================
    // GET /api/workspaces/:id/git/commits
    // ========================================================================

    describe('GET /api/workspaces/:id/git/commits', () => {
        it('returns commits and unpushedCount', async () => {
            const logOutput = [
                'abc123def456789\nabc123d\nInitial commit\nJohn Doe\njohn@example.com\n2026-01-15T10:00:00+00:00\n\n',
                'def456abc789012\ndef456a\nAdd feature\nJane Smith\njane@example.com\n2026-01-16T12:00:00+00:00\nabc123def456789\nThis is the commit body\nwith multiple lines',
            ].join('\0');

            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') return logOutput;
                return '';
            });
            mockGetBranchStatus.mockReturnValue({ name: 'main', isDetached: false, ahead: 1, behind: 0, hasUncommittedChanges: false });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?limit=50`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.commits).toHaveLength(2);
            expect(data.unpushedCount).toBe(1);
            expect(data.commits[0].hash).toBe('abc123def456789');
            expect(data.commits[0].shortHash).toBe('abc123d');
            expect(data.commits[0].subject).toBe('Initial commit');
            expect(data.commits[0].author).toBe('John Doe');
            expect(data.commits[0].authorEmail).toBe('john@example.com');
            expect(data.commits[0].body).toBe('');
            expect(data.commits[1].parentHashes).toEqual(['abc123def456789']);
            expect(data.commits[1].body).toBe('This is the commit body\nwith multiple lines');
        });

        it('returns empty list when no commits', async () => {
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') return '';
                return '';
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.commits).toEqual([]);
            expect(data.unpushedCount).toBe(0);
        });

        it('returns empty on git error (non-git repo)', async () => {
            mockForgeExecGit.mockImplementation(() => {
                throw new Error('fatal: not a git repository');
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.commits).toEqual([]);
            expect(data.unpushedCount).toBe(0);
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/git/commits`);
            expect(res.status).toBe(404);
        });

        it('handles unpushedCount when no upstream (getBranchStatus returns null)', async () => {
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') return 'a1b2c3\na1b2\nCommit\nDev\ndev@example.com\n2026-01-01T00:00:00Z\n\n';
                return '';
            });
            mockGetBranchStatus.mockReturnValue(null);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits`);
            const data = res.json();
            expect(data.unpushedCount).toBe(0);
            expect(data.upstream).toBeUndefined();
            expect(data.commits).toHaveLength(1);
        });

        it('names the upstream only when the comparison resolved', async () => {
            mockForgeExecGit.mockImplementation((args: string[]) => args[0] === 'log'
                ? 'a1b2c3\na1b2\nCommit\nDev\ndev@example.com\n2026-01-01T00:00:00Z\n\n' : '');
            const read = async () => (await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?refresh=true`)).json();

            mockGetBranchStatus.mockReturnValue({ name: 'main', isDetached: false, ahead: 0, behind: 0, trackingBranch: 'origin/main', hasUncommittedChanges: false });
            expect(await read()).toMatchObject({ unpushedCount: 0, upstream: 'origin/main' });

            // No tracking branch: ahead 0 is "unknown", never "all pushed".
            mockGetBranchStatus.mockReturnValue({ name: 'topic', isDetached: false, ahead: 0, behind: 0, hasUncommittedChanges: false });
            expect((await read()).upstream).toBeUndefined();

            mockGetBranchStatus.mockReturnValue({ name: '', isDetached: true, detachedHash: 'a1b2c3', ahead: 0, behind: 0, trackingBranch: 'origin/main', hasUncommittedChanges: false });
            expect((await read()).upstream).toBeUndefined();
        });

        it('respects limit and skip query params', async () => {
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') {
                    expect(args).toContain('--skip=5');
                    expect(args).toContain('--max-count=10');
                    return '';
                }
                return '';
            });

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?limit=10&skip=5`);
        });

        it('passes --grep flag when search query is provided', async () => {
            let capturedArgs: string[] = [];
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') { capturedArgs = args; return ''; }
                return '';
            });

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=fix+auth`);
            expect(capturedArgs.some(a => a.includes('--grep='))).toBe(true);
            expect(capturedArgs.some(a => a.includes('fix auth'))).toBe(true);
            expect(capturedArgs).toContain('--regexp-ignore-case');
        });

        it('does not include --grep when search is empty', async () => {
            let capturedArgs: string[] = [];
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') { capturedArgs = args; return ''; }
                return '';
            });

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=`);
            expect(capturedArgs.some(a => a.includes('--grep'))).toBe(false);
        });

        it('looks up by full commit hash (40-char hex) using execGit (shell-safe)', async () => {
            const hash = 'f4965316a6f17d4eea9d817102b90d68b17b9d21';
            const logOutput = `${hash}\nf496531\nFix something\nDev\ndev@example.com\n2026-01-01T00:00:00Z\n\n`;
            mockForgeExecGit.mockReturnValue(logOutput);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=${hash}`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.commits).toHaveLength(1);
            expect(data.commits[0].hash).toBe(hash);
            // Verify execGit was called with args array (bypasses shell)
            expect(mockForgeExecGit).toHaveBeenCalledWith(
                expect.arrayContaining([`${hash}^!`]),
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('looks up by short commit hash (7-char hex) using execGit (shell-safe)', async () => {
            const shortHash = 'f496531';
            const logOutput = `f4965316a6f17d4eea9d817102b90d68b17b9d21\n${shortHash}\nFix something\nDev\ndev@example.com\n2026-01-01T00:00:00Z\n\n`;
            mockForgeExecGit.mockReturnValue(logOutput);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=${shortHash}`);
            expect(res.status).toBe(200);
            expect(mockForgeExecGit).toHaveBeenCalledWith(
                expect.arrayContaining([`${shortHash}^!`]),
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('returns empty commits when hash does not exist in repo', async () => {
            const hash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
            mockForgeExecGit.mockImplementation(() => {
                throw new Error('fatal: bad object ' + hash);
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=${hash}`);
            expect(res.status).toBe(200);
            expect(res.json().commits).toEqual([]);
        });

        it('uses --grep for non-hex search terms (not treated as hash)', async () => {
            let capturedArgs: string[] = [];
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') { capturedArgs = args; return ''; }
                return '';
            });

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=fix+auth`);
            expect(capturedArgs.some(a => a.includes('--grep='))).toBe(true);
            expect(capturedArgs.some(a => a.includes('^!'))).toBe(false);
        });

        it('uses --grep for string that looks partially like a hash but has non-hex chars', async () => {
            let capturedArgs: string[] = [];
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') { capturedArgs = args; return ''; }
                return '';
            });

            // 'g' is not a valid hex character
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=abcdefg`);
            expect(capturedArgs.some(a => a.includes('--grep='))).toBe(true);
            expect(capturedArgs.some(a => a.includes('^!'))).toBe(false);
        });

        it('uses separate cache keys for different search queries', async () => {
            const logOutput = 'abc123def456789\nabc123d\nFix auth bug\nDev\ndev@example.com\n2026-01-01T00:00:00Z\n\n';
            let callCount = 0;
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') { callCount++; return logOutput; }
                return '';
            });

            // First call with search=fix
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=fix`);
            // Second call with search=auth — should not use cached result from search=fix
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits?search=auth`);
            // Third call with no search — should be a separate cache entry
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits`);
            expect(callCount).toBe(3);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/commits/:hash (single commit)
    // ========================================================================

    describe('GET /api/workspaces/:id/git/commits/:hash', () => {
        it('returns single commit details', async () => {
            const logOutput = 'abc123def456789\nabc123d\nInitial commit\nJohn Doe\njohn@example.com\n2026-01-15T10:00:00+00:00\n\nBody text';
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') return logOutput;
                return '';
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456789`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.hash).toBe('abc123def456789');
            expect(data.shortHash).toBe('abc123d');
            expect(data.subject).toBe('Initial commit');
            expect(data.author).toBe('John Doe');
            expect(data.authorEmail).toBe('john@example.com');
            expect(data.body).toBe('Body text');
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/git/commits/abc123def456789`);
            expect(res.status).toBe(404);
        });

        it('returns 404 when commit does not exist', async () => {
            mockForgeExecGit.mockImplementation(() => {
                throw new Error('fatal: bad object');
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/deadbeefdeadbeef`);
            expect(res.status).toBe(404);
        });

        it('caches the result on subsequent calls', async () => {
            const logOutput = 'abc123def456789\nabc123d\nCached commit\nDev\ndev@test.com\n2026-01-01T00:00:00Z\n\n';
            mockForgeExecGit.mockImplementation((args: string[]) => {
                if (args[0] === 'log') return logOutput;
                return '';
            });

            const res1 = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456789`);
            expect(res1.status).toBe(200);

            // Second call should use cache — reset mock to confirm it's not called again
            mockForgeExecGit.mockReset();
            const res2 = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456789`);
            expect(res2.status).toBe(200);
            expect(res2.json().subject).toBe('Cached commit');
            expect(mockForgeExecGit).not.toHaveBeenCalled();
        });
    });

    // ========================================================================
    // POST /api/workspaces/:id/git/patch/export
    // ========================================================================

    describe('POST /api/workspaces/:id/git/patch/export', () => {
        const fullHash = 'abcdef1234567890abcdef1234567890abcdef12';

        it('returns a format-patch payload with source commit and workspace metadata', async () => {
            mockExportCommitPatch.mockResolvedValue({
                success: true,
                commitHash: fullHash,
                subject: 'Add portable patch export',
                authorName: 'Patch Author',
                authorEmail: 'patch-author@example.test',
                authorDate: '2026-06-04T04:00:00+00:00',
                patch: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Add portable patch export\n',
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hash: 'abcdef1' }),
            });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data).toEqual({
                sourceWorkspace: { id: WORKSPACE_ID, name: 'Test Repo' },
                sourceCommit: {
                    hash: fullHash,
                    subject: 'Add portable patch export',
                    author: {
                        name: 'Patch Author',
                        email: 'patch-author@example.test',
                        date: '2026-06-04T04:00:00+00:00',
                    },
                },
                normalizedSourceRemoteUrl: 'example.com/org/repo',
                sourceRepoName: 'repo',
                patch: {
                    format: 'format-patch',
                    body: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Add portable patch export\n',
                },
            });
            expect(mockExportCommitPatch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'abcdef1');
        });

        it('exports a range via hashes[] into one mailbox with ordered sourceCommits', async () => {
            const fullA = 'aaaaaaa1234567890aaaaaaa1234567890aaaaaaa1';
            const fullB = 'bbbbbbb1234567890bbbbbbb1234567890bbbbbbb2';
            mockExportCommitPatches.mockResolvedValue({
                success: true,
                patch: 'From aaaaaaa1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] First\n\nFrom bbbbbbb1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Second\n',
                commits: [
                    { commitHash: fullA, subject: 'First', authorName: 'Ada Dev', authorEmail: 'ada@example.test', authorDate: '2026-06-04T04:00:00+00:00', patch: '' },
                    { commitHash: fullB, subject: 'Second', authorName: 'Ada Dev', authorEmail: 'ada@example.test', authorDate: '2026-06-04T04:01:00+00:00', patch: '' },
                ],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hashes: ['aaaaaaa1', 'bbbbbbb2'] }),
            });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.sourceCommits.map((commit: any) => commit.hash)).toEqual([fullA, fullB]);
            expect(data.sourceCommit.hash).toBe(fullA);
            expect(data.patch.body).toContain('First');
            expect(data.patch.body).toContain('Second');
            expect(mockExportCommitPatches).toHaveBeenCalledWith(WORKSPACE_ROOT, ['aaaaaaa1', 'bbbbbbb2']);
            expect(mockExportCommitPatch).not.toHaveBeenCalled();
        });

        it('rejects a hashes[] payload containing an invalid hash', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hashes: ['abcdef1', 'bad;rm'] }),
            });

            expect(res.status).toBe(400);
            expect(mockExportCommitPatches).not.toHaveBeenCalled();
        });

        it('returns 404 when the commit cannot be exported', async () => {
            mockExportCommitPatch.mockResolvedValue({ success: false, error: 'fatal: bad object deadbeef' });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hash: 'deadbeef' }),
            });

            expect(res.status).toBe(404);
            expect(res.json().error).toBe('Commit not found');
        });

        it('does not leak source root paths or remote credentials in the payload', async () => {
            mockExportCommitPatch.mockResolvedValue({
                success: true,
                commitHash: fullHash,
                subject: 'Avoid leaking local paths',
                authorName: 'Patch Author',
                authorEmail: 'patch-author@example.test',
                authorDate: '2026-06-04T04:00:00+00:00',
                patch: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Avoid leaking local paths\n',
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hash: 'abcdef1' }),
            });

            expect(res.status).toBe(200);
            expect(res.body).not.toContain(WORKSPACE_ROOT);
            expect(res.body).not.toContain('token');
            expect(res.json().normalizedSourceRemoteUrl).toBe('example.com/org/repo');
        });
    });

    // ========================================================================
    // POST /api/workspaces/:id/git/patch/apply
    // ========================================================================

    describe('POST /api/workspaces/:id/git/patch/apply', () => {
        const patch = {
            format: 'format-patch',
            body: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Add portable patch apply\n',
        };
        /** Every apply must identify its source repo; this one matches the test workspace's origin. */
        const sourceRepo = { normalizedSourceRemoteUrl: 'https://token@example.com/org/repo.git' };

        it('applies a patch payload and returns target branch plus new commit hash', async () => {
            mockApplyCommitPatch.mockResolvedValue({
                success: true,
                conflicts: false,
                message: 'Patch applied successfully',
                headHash: 'fedcba9876543210fedcba9876543210fedcba98',
                stashed: false,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({
                    patch,
                    sourceServer: { id: 'local', label: 'Local CoC', url: '/Users/source/private' },
                    sourceWorkspace: { id: 'ws-source', name: 'Source Repo', rootPath: '/Users/source/private/repo' },
                    sourceCommit: {
                        hash: 'abcdef1234567890abcdef1234567890abcdef12',
                        subject: 'Add portable patch apply',
                        author: {
                            name: 'Patch Author',
                            email: 'patch-author@example.test',
                            date: '2026-06-04T04:01:00+00:00',
                        },
                    },
                    normalizedSourceRemoteUrl: 'https://token@example.com/org/repo.git',
                }),
            });

            expect(res.status).toBe(200);
            const body = res.json();
            expect(body).toMatchObject({
                success: true,
                targetWorkspace: { id: WORKSPACE_ID, name: 'Test Repo' },
                targetBranch: 'main',
                targetHead: 'fedcba9876543210fedcba9876543210fedcba98',
                newCommitHash: 'fedcba9876543210fedcba9876543210fedcba98',
                stashed: false,
                operation: {
                    workspaceId: WORKSPACE_ID,
                    op: 'cherry-pick-transfer',
                    status: 'success',
                    metadata: {
                        kind: 'patch-transfer',
                        sourceServer: { id: 'local', label: 'Local CoC' },
                        sourceWorkspace: { id: 'ws-source', name: 'Source Repo' },
                        sourceCommit: {
                            hash: 'abcdef1234567890abcdef1234567890abcdef12',
                            subject: 'Add portable patch apply',
                            author: {
                                name: 'Patch Author',
                                email: 'patch-author@example.test',
                                date: '2026-06-04T04:01:00+00:00',
                            },
                        },
                        normalizedSourceRemoteUrl: 'example.com/org/repo',
                        targetWorkspace: { id: WORKSPACE_ID, name: 'Test Repo' },
                        targetBranch: 'main',
                        targetHead: 'fedcba9876543210fedcba9876543210fedcba98',
                        newCommitHash: 'fedcba9876543210fedcba9876543210fedcba98',
                        stashed: false,
                    },
                },
            });
            expect(body.operation.id).toMatch(/^cherry-pick-transfer-/);
            expect(body.operation.startedAt).toEqual(expect.any(String));
            expect(body.operation.finishedAt).toEqual(expect.any(String));
            expect(JSON.stringify(body.operation)).not.toContain('/Users/source/private');
            expect(JSON.stringify(body.operation)).not.toContain('token');
            expect(mockApplyCommitPatch).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                patch.body,
                { stashAndContinue: false, stashMessage: 'CoC patch-transfer cherry-pick' },
            );
            expect(mockBroadcastGitChanged).toHaveBeenCalledWith(WORKSPACE_ID, 'patch-apply');

            const latestRes = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/latest?op=cherry-pick-transfer`);
            expect(latestRes.status).toBe(200);
            expect(latestRes.json()).toMatchObject({
                id: body.operation.id,
                op: 'cherry-pick-transfer',
                metadata: {
                    sourceCommit: { hash: 'abcdef1234567890abcdef1234567890abcdef12' },
                    normalizedSourceRemoteUrl: 'example.com/org/repo',
                    newCommitHash: 'fedcba9876543210fedcba9876543210fedcba98',
                },
            });
        });

        it('threads appliedCount and sourceCommits through a range apply', async () => {
            mockApplyCommitPatch.mockResolvedValue({
                success: true,
                conflicts: false,
                message: 'Patch applied successfully',
                headHash: 'fedcba9876543210fedcba9876543210fedcba98',
                stashed: false,
                appliedCount: 2,
            });
            const sourceCommits = [
                { hash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111', subject: 'First' },
                { hash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222', subject: 'Second' },
            ];

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({ patch, ...sourceRepo, sourceCommit: sourceCommits[0], sourceCommits }),
            });

            expect(res.status).toBe(200);
            const body = res.json();
            expect(body.appliedCount).toBe(2);
            expect(body.operation.metadata.sourceCommits.map((commit: any) => commit.hash)).toEqual([
                'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
                'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
            ]);
        });

        it('passes explicit stashAndContinue to the service and reports stashed success', async () => {
            mockHasUncommittedChanges.mockReturnValue(true);
            mockGetBranchStatus.mockReturnValue({ name: 'main', isDetached: false, ahead: 0, behind: 0, hasUncommittedChanges: true });
            mockApplyCommitPatch.mockResolvedValue({
                success: true,
                conflicts: false,
                message: 'Patch applied successfully',
                headHash: '1234567890abcdef1234567890abcdef12345678',
                stashed: true,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({ patch, ...sourceRepo, stashAndContinue: true }),
            });

            expect(res.status).toBe(200);
            expect(res.json().stashed).toBe(true);
            expect(mockApplyCommitPatch).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                patch.body,
                { stashAndContinue: true, stashMessage: 'CoC patch-transfer cherry-pick' },
            );
        });

        it('returns 409 dirty when the target has uncommitted changes and stash is not explicit', async () => {
            mockApplyCommitPatch.mockResolvedValue({
                success: false,
                conflicts: false,
                dirty: true,
                stashed: false,
                message: 'Target workspace has uncommitted changes. Choose stash and continue to proceed explicitly.',
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({ patch, ...sourceRepo }),
            });

            expect(res.status).toBe(409);
            expect(res.json()).toEqual({
                error: 'Target workspace has uncommitted changes. Choose stash and continue to proceed explicitly.',
                dirty: true,
                stashed: false,
            });
            expect(mockBroadcastGitChanged).not.toHaveBeenCalled();
        });

        it('returns conflict-style 409 when git am reports conflicts', async () => {
            mockApplyCommitPatch.mockResolvedValue({
                success: false,
                conflicts: true,
                message: 'Patch failed at 0001 Add portable patch apply',
                stashed: false,
                gitState: {
                    operation: 'cherry-pick',
                    gitOperation: 'am',
                    conflictFiles: ['src/conflict.ts'],
                },
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({ patch, ...sourceRepo }),
            });

            expect(res.status).toBe(409);
            expect(res.json()).toEqual({
                error: 'Patch failed at 0001 Add portable patch apply',
                conflicts: true,
                stashed: false,
                gitState: {
                    operation: 'cherry-pick',
                    gitOperation: 'am',
                    conflictFiles: ['src/conflict.ts'],
                },
            });
            expect(mockBroadcastGitChanged).not.toHaveBeenCalled();
        });

        it('blocks when another git operation is already in progress', async () => {
            mockGetRepoState.mockReturnValue({
                operation: 'cherry-pick',
                gitOperation: 'am',
                conflictFiles: ['src/conflict.ts'],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({ patch, ...sourceRepo }),
            });

            expect(res.status).toBe(409);
            expect(res.json()).toEqual({
                error: 'Target workspace already has a am operation in progress',
                operation: 'cherry-pick',
                gitOperation: 'am',
                conflictFiles: ['src/conflict.ts'],
            });
            expect(mockApplyCommitPatch).not.toHaveBeenCalled();
        });

        it('returns 400 for an invalid patch payload shape', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/apply`, {
                method: 'POST',
                body: JSON.stringify({ patch: { format: 'diff', body: 'not a format patch' } }),
            });

            expect(res.status).toBe(400);
            expect(mockApplyCommitPatch).not.toHaveBeenCalled();
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git-info
    // ========================================================================

    describe('GET /api/workspaces/:id/git-info', () => {
        it('returns branch, dirty, ahead, behind for a valid git repo', async () => {
            mockGetRepositoryStatus.mockReturnValue({ branch: 'feature/my-branch', isDetached: false, dirty: true, ahead: 2, behind: 1, unborn: false });
            mockExecSync.mockReturnValue(''); // for detectRemoteUrl

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git-info`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.isGitRepo).toBe(true);
            expect(data.branch).toBe('feature/my-branch');
            expect(data.dirty).toBe(true);
            expect(data.ahead).toBe(2);
            expect(data.behind).toBe(1);
        });

        it('returns isGitRepo false when getRepositoryStatus returns null', async () => {
            mockGetRepositoryStatus.mockReturnValue(null);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git-info`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.isGitRepo).toBe(false);
            expect(data.branch).toBeNull();
        });

        it('returns ahead=0 behind=0 when no upstream tracking branch', async () => {
            mockGetRepositoryStatus.mockReturnValue({ branch: 'main', isDetached: false, dirty: false, ahead: 0, behind: 0, unborn: false });
            mockExecSync.mockReturnValue('');

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git-info`);
            const data = res.json();
            expect(data.ahead).toBe(0);
            expect(data.behind).toBe(0);
            expect(data.isGitRepo).toBe(true);
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/git-info`);
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/commits/:hash/files
    // ========================================================================

    describe('GET /api/workspaces/:id/git/commits/:hash/files', () => {
        it('renders the addon file list with additions, deletions and oldPath', async () => {
            mockGitCommitFiles.mockResolvedValue({
                parentHash: 'parent123',
                files: [
                    { path: 'src/index.ts', status: 'modified', additions: 10, deletions: 3 },
                    { path: 'src/new-file.ts', status: 'added', additions: 25, deletions: 0 },
                    { path: 'old-file.ts', status: 'deleted', additions: 0, deletions: 15 },
                ],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.files).toEqual([
                { status: 'M', path: 'src/index.ts', additions: 10, deletions: 3 },
                { status: 'A', path: 'src/new-file.ts', additions: 25, deletions: 0 },
                { status: 'D', path: 'old-file.ts', additions: 0, deletions: 15 },
            ]);
        });

        it('returns rename info with oldPath', async () => {
            mockGitCommitFiles.mockResolvedValue({
                parentHash: 'parent123',
                files: [
                    { path: 'new/path.ts', originalPath: 'old/path.ts', status: 'renamed', additions: 5, deletions: 2 },
                ],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.status).toBe(200);
            expect(res.json().files).toEqual([
                { status: 'R', path: 'new/path.ts', oldPath: 'old/path.ts', additions: 5, deletions: 2 },
            ]);
        });

        it('leaves the line counts off a binary file rather than reporting zero', async () => {
            mockGitCommitFiles.mockResolvedValue({
                parentHash: 'parent123',
                files: [{ path: 'assets/logo.png', status: 'modified' }],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.status).toBe(200);
            expect(res.json().files).toEqual([{ status: 'M', path: 'assets/logo.png' }]);
        });

        it('reports a typechange as a modification, the way the shared parser reads it', async () => {
            mockGitCommitFiles.mockResolvedValue({
                parentHash: 'parent123',
                files: [{ path: 'link', status: 'modified', additions: 1, deletions: 1 }],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.json().files[0].status).toBe('M');
        });

        it('asks the addon for the commit, and does not build git argv itself', async () => {
            mockGitCommitFiles.mockResolvedValue({ parentHash: '', files: [] });

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(mockGitCommitFiles).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                'abc123def456',
                expect.objectContaining({ timeout: expect.any(Number) }),
            );
            expect(mockForgeExecGit).not.toHaveBeenCalled();
        });

        it('returns error on git failure', async () => {
            mockGitCommitFiles.mockRejectedValue(new Error('bad object abc123'));

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.status).toBe(400);
            expect(res.json().error).toContain('Failed to get commit files');
        });

        it('surfaces a stale native capability with rebuild instructions', async () => {
            const { NativeAddonLoadError } = await import('@plusplusoneplusplus/coc-native');
            mockGitCommitFiles.mockRejectedValue(new NativeAddonLoadError('rebuild with npm run build:native -w packages/coc-native'));
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.status).toBe(500);
            expect(res.json().error).toContain('npm run build:native -w packages/coc-native');
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/git/commits/abc123def456/files`);
            expect(res.status).toBe(404);
        });

        it('handles a commit that touched nothing', async () => {
            mockGitCommitFiles.mockResolvedValue({ parentHash: '', files: [] });
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files`);
            expect(res.status).toBe(200);
            expect(res.json().files).toEqual([]);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/commits/:hash/diff
    // ========================================================================

    describe('GET /api/workspaces/:id/git/commits/:hash/diff', () => {
        it('returns diff for a commit', async () => {
            const diffOutput = 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new';
            mockForgeExecGit.mockReturnValue(diffOutput);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe(diffOutput);
        });

        it('returns error on git failure', async () => {
            mockForgeExecGit.mockImplementation(() => {
                throw new Error('bad object deadbeef');
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/deadbeef1234/diff`);
            expect(res.status).toBe(400);
            const data = res.json();
            expect(data.error).toContain('Failed to get commit diff');
        });

        it('reports a native capability failure with its rebuild instruction', async () => {
            const { NativeAddonLoadError } = await vi.importActual<typeof import('@plusplusoneplusplus/coc-native')>('@plusplusoneplusplus/coc-native');
            mockForgeExecGit.mockRejectedValue(new NativeAddonLoadError('Rebuild with npm run build:native -w packages/coc-native'));
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/diff`);
            expect(res.status).toBe(500);
            expect(res.json().error).toContain('npm run build:native');
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/git/commits/abc123def456/diff`);
            expect(res.status).toBe(404);
        });

        it('returns empty diff', async () => {
            mockForgeExecGit.mockReturnValue('');
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/diff`);
            expect(res.status).toBe(200);
            expect(res.json().diff).toBe('');
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/commits/:hash/files/*/diff
    // ========================================================================

    describe('GET /api/workspaces/:id/git/commits/:hash/files/*/diff', () => {
        it('returns diff for a specific file in a commit', async () => {
            const diffOutput = 'diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new';
            mockForgeExecGit.mockReturnValue(diffOutput);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files/${encodeURIComponent('src/index.ts')}/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe(diffOutput);
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/git/commits/abc123def456/files/${encodeURIComponent('src/index.ts')}/diff`);
            expect(res.status).toBe(404);
        });

        it('reads patch output again rather than using a route patch cache', async () => {
            mockForgeExecGit.mockReturnValue('first patch');
            const url = `${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files/f.ts/diff`;
            expect((await request(url)).json()).toEqual({ diff: 'first patch' });
            mockForgeExecGit.mockReturnValue('fresh patch');
            expect((await request(url)).json()).toEqual({ diff: 'fresh patch' });
        });

        it('returns error on git failure', async () => {
            mockForgeExecGit.mockImplementation(() => {
                throw new Error('bad object deadbeef');
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/deadbeef1234/files/${encodeURIComponent('src/index.ts')}/diff`);
            expect(res.status).toBe(400);
            const data = res.json();
            expect(data.error).toContain('Failed to get commit file diff');
        });

        it('handles deeply nested file paths', async () => {
            const diffOutput = 'diff for nested file';
            mockForgeExecGit.mockReturnValue(diffOutput);

            const filePath = 'packages/coc-server/src/api-handler.ts';
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123def456/files/${encodeURIComponent(filePath)}/diff`);
            expect(res.status).toBe(200);
            expect(res.json().diff).toBe(diffOutput);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/commits/:hash/files/*/content
    // ========================================================================

    describe('GET /api/workspaces/:id/git/commits/:hash/files/*/content', () => {
        it('returns full file content for a commit file', async () => {
            mockGitFileContentAtCommit.mockResolvedValue('first line\nsecond line\n');

            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123/files/${encodeURIComponent('docs/readme.md')}/content`
            );

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.path).toBe('docs/readme.md');
            expect(data.fileName).toBe('readme.md');
            expect(data.lines).toEqual(['first line', 'second line']);
            expect(data.totalLines).toBe(2);
            expect(data.truncated).toBe(false);
            expect(data.language).toBe('md');
            expect(data.resolvedRef).toBe('abc123:docs/readme.md');
            expect(mockGitFileContentAtCommit).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                'abc123',
                'docs/readme.md',
            );
            expect(mockForgeExecGit).not.toHaveBeenCalled();
        });

        it('falls back to the parent ref when the file was deleted in the commit', async () => {
            // A path that names nothing at the commit answers `null` rather
            // than exiting non-zero, and that is what drives the fallback.
            mockGitFileContentAtCommit.mockImplementation(async (_root: string, rev: string) =>
                rev === 'abc123' ? null : 'deleted content\n');

            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123/files/${encodeURIComponent('docs/removed.md')}/content`
            );

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.lines).toEqual(['deleted content']);
            expect(data.resolvedRef).toBe('abc123^:docs/removed.md');
            expect(mockGitFileContentAtCommit).toHaveBeenCalledTimes(2);
        });

        it('returns 400 when the file is at neither the commit nor its parent', async () => {
            mockGitFileContentAtCommit.mockResolvedValue(null);

            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123/files/${encodeURIComponent('docs/missing.md')}/content`
            );

            expect(res.status).toBe(400);
            expect(res.json().error).toContain('Failed to get commit file content');
        });

        it('returns 400 when the repository itself cannot be read', async () => {
            mockGitFileContentAtCommit.mockRejectedValue(new Error('fatal: bad object'));

            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123/files/${encodeURIComponent('docs/missing.md')}/content`
            );

            expect(res.status).toBe(400);
            expect(res.json().error).toContain('Failed to get commit file content');
        });

        it('keeps a file that ends without a newline distinct from one that does', async () => {
            mockGitFileContentAtCommit.mockResolvedValue('only line');

            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc123/files/${encodeURIComponent('a.txt')}/content`
            );

            expect(res.json().lines).toEqual(['only line']);
        });
    });

    // ========================================================================
    // Hash validation (regex route pattern)
    // ========================================================================

    describe('hash validation', () => {
        it('rejects invalid hash characters in files endpoint', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/ZZZZ/files`);
            // Route pattern only matches [a-f0-9]{4,40}, so non-matching gives 404
            expect(res.status).toBe(404);
        });

        it('rejects hash that is too short (< 4 chars)', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abc/files`);
            expect(res.status).toBe(404);
        });

        it('accepts minimum valid hash length (4 chars)', async () => {
            mockForgeExecGit.mockReturnValue('');
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/commits/abcd/files`);
            expect(res.status).toBe(200);
        });
    });
});
