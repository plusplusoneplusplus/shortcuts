/**
 * Tests for the four git branch-range API routes:
 * - GET /api/workspaces/:id/git/branch-range
 * - GET /api/workspaces/:id/git/branch-range/files
 * - GET /api/workspaces/:id/git/branch-range/diff
 * - GET /api/workspaces/:id/git/branch-range/files/:path/diff
 *
 * Mocks GitRangeService from forge to isolate API layer.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';
import { gitCache } from '../../src/server/git/git-cache';

// ============================================================================
// Mock GitRangeService and child_process
// ============================================================================

const mockDetectCommitRange = vi.fn();
const mockLoadGitHistory = vi.fn();
const mockGetRangeDiff = vi.fn();
const mockGetFileDiff = vi.fn();
const mockGetCurrentBranch = vi.fn().mockResolvedValue('feature/foo');
const mockResolveBaseRef = vi.fn().mockReturnValue({ baseRef: 'origin/main', baseMode: 'default-branch' });

const mockExecSync = vi.fn();
vi.mock('child_process', function () { return ({
    execSync: (...args: any[]) => mockExecSync(...args),
}); });

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return {
        ...actual,
        loadRangePatch: async (root: string, base: string, head: string, file: string, options?: { maxLines?: number }) => {
            const { loadNativeGit } = await vi.importActual<typeof import('@plusplusoneplusplus/coc-native')>('@plusplusoneplusplus/coc-native');
            return loadNativeGit().processGitPatch(await mockGetFileDiff(root, base, head, file, options), options?.maxLines);
        },
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            detectCommitRange: mockDetectCommitRange,
            getRangeDiff: mockGetRangeDiff,
            getFileDiff: mockGetFileDiff,
            getCurrentBranch: mockGetCurrentBranch,
            resolveBaseRef: mockResolveBaseRef,
        }); }),
    };
});

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        loadGitHistory: (...args: unknown[]) => mockLoadGitHistory(...args),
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
// Fixtures
// ============================================================================

const WORKSPACE_ID = 'ws-branch-test';
const WORKSPACE_ROOT = '/test/repo';
const UNKNOWN_WORKSPACE = 'ws-nonexistent';

const MOCK_RANGE = {
    baseRef: 'origin/main',
    headRef: 'HEAD',
    commitCount: 3,
    files: [
        { path: 'src/index.ts', status: 'M', additions: 10, deletions: 2, oldPath: undefined, repositoryRoot: WORKSPACE_ROOT },
        { path: 'src/utils/helper.ts', status: 'A', additions: 25, deletions: 0, oldPath: undefined, repositoryRoot: WORKSPACE_ROOT },
    ],
    additions: 35,
    deletions: 2,
    mergeBase: 'abc123def456',
    branchName: 'feature/foo',
    repositoryRoot: WORKSPACE_ROOT,
    repositoryName: 'repo',
};

const MOCK_DIFF = `diff --git a/src/index.ts b/src/index.ts
index abc1234..def5678 100644
--- a/src/index.ts
+++ b/src/index.ts
@@ -1,3 +1,5 @@
+import { something } from './utils';
+
 export function main() {
-    console.log('hello');
+    console.log('hello world');
 }`;

const MOCK_FILE_DIFF = `diff --git a/src/utils/helper.ts b/src/utils/helper.ts
new file mode 100644
--- /dev/null
+++ b/src/utils/helper.ts
@@ -0,0 +1,5 @@
+export function helper() {
+    return 42;
+}`;

// ============================================================================
// Test Suite
// ============================================================================

describe('Git Branch Range API endpoints', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;

    const base = () => `http://127.0.0.1:${port}`;

    beforeAll(async () => {
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Test Repo', rootPath: WORKSPACE_ROOT },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store);
        registerGitRestRoutes(routes, { store: store });
        const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        mockDetectCommitRange.mockReset();
        mockLoadGitHistory.mockReset().mockResolvedValue([]);
        mockGetRangeDiff.mockReset();
        mockGetFileDiff.mockReset();
        mockExecSync.mockReset();
        mockGetCurrentBranch.mockResolvedValue('feature/foo');
        mockResolveBaseRef.mockReset();
        mockResolveBaseRef.mockReturnValue({ baseRef: 'origin/main', baseMode: 'default-branch' });
        gitCache.clear();
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/branch-range
    // ========================================================================

    describe('GET /api/workspaces/:id/git/branch-range', () => {
        it('returns GitCommitRange when on a feature branch', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.baseRef).toBe('origin/main');
            expect(data.headRef).toBe('HEAD');
            expect(data.commitCount).toBe(3);
            expect(data.branchName).toBe('feature/foo');
            expect(data.files).toHaveLength(2);
            expect(data.additions).toBe(35);
            expect(data.deletions).toBe(2);
        });

        it('supplies the resolved range commits through the shared history loader', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockLoadGitHistory.mockResolvedValue([{ hash: 'abc123', shortHash: 'abc123', subject: 'Real change', authorName: 'Author', authorEmail: 'a@example.test', date: '2026-01-01', parentHashes: 'parent1 parent2', body: 'Details' }]);
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(res.json().commits).toEqual([{ hash: 'abc123', shortHash: 'abc123', subject: 'Real change', author: 'Author', authorEmail: 'a@example.test', date: '2026-01-01T00:00:00.000Z', parentHashes: ['parent1', 'parent2'], body: 'Details' }]);
            expect(mockLoadGitHistory).toHaveBeenCalledWith(expect.any(String), { maxCount: 500, skip: 0 }, 'origin/main..HEAD');
        });
        it('returns resolved base/head identities even when only the base moves', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockLoadGitHistory.mockImplementation((_root, options, rev) => Promise.resolve(options.maxCount === 1 ? [{ hash: rev === 'HEAD' ? 'head-sha' : 'base-sha' }] : []));
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(res.json()).toMatchObject({ baseSha: 'base-sha', headSha: 'head-sha', commits: [] });
            expect(mockLoadGitHistory).toHaveBeenCalledWith(expect.any(String), { maxCount: 1, skip: 0 }, 'origin/main');
            expect(mockLoadGitHistory).toHaveBeenCalledWith(expect.any(String), { maxCount: 1, skip: 0 }, 'HEAD');
        });

        it('keeps file comparison available when scope metadata fails', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockLoadGitHistory.mockRejectedValue(new Error('History unavailable'));
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(res.status).toBe(200);
            expect(res.json().files).toHaveLength(2);
            expect(res.json().commits ?? []).toEqual([]);
        });

        it('returns onDefaultBranch with branchName when detectCommitRange returns null', async () => {
            mockDetectCommitRange.mockReturnValue(null);
            mockGetCurrentBranch.mockResolvedValue('pr/some-feature-branch');

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({
                onDefaultBranch: true,
                branchName: 'pr/some-feature-branch',
                baseMode: 'default-branch',
                baseRef: 'origin/main',
            });
        });

        it('returns onDefaultBranch with branchName on git error', async () => {
            mockDetectCommitRange.mockImplementation(() => { throw new Error('not a git repo'); });
            mockGetCurrentBranch.mockResolvedValue('my-branch');

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({ onDefaultBranch: true, branchName: 'my-branch', baseMode: 'default-branch' });
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/${UNKNOWN_WORKSPACE}/git/branch-range`);
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/branch-range/files
    // ========================================================================

    describe('GET /api/workspaces/:id/git/branch-range/files', () => {
        it('returns file list when on feature branch', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.files).toHaveLength(2);
            expect(data.files[0].path).toBe('src/index.ts');
            expect(data.files[0].status).toBe('M');
            expect(data.files[1].path).toBe('src/utils/helper.ts');
            expect(data.files[1].status).toBe('A');
        });

        it('returns empty files when on default branch', async () => {
            mockDetectCommitRange.mockReturnValue(null);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({ files: [] });
        });

        it('returns empty files on git error', async () => {
            mockDetectCommitRange.mockImplementation(() => { throw new Error('git error'); });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({ files: [] });
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/${UNKNOWN_WORKSPACE}/git/branch-range/files`);
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/branch-range/diff
    // ========================================================================

    describe('GET /api/workspaces/:id/git/branch-range/diff', () => {
        it('returns diff string when on feature branch', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockGetRangeDiff.mockReturnValue(MOCK_DIFF);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe(MOCK_DIFF);
            expect(mockGetRangeDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, 'origin/main', 'HEAD', expect.any(AbortSignal));
        });

        it('returns empty diff when on default branch', async () => {
            mockDetectCommitRange.mockReturnValue(null);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/diff`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({ diff: '' });
            expect(mockGetRangeDiff).not.toHaveBeenCalled();
        });

        it('returns empty diff on git error', async () => {
            mockDetectCommitRange.mockImplementation(() => { throw new Error('git error'); });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/diff`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({ diff: '' });
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/${UNKNOWN_WORKSPACE}/git/branch-range/diff`);
            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // GET /api/workspaces/:id/git/branch-range/files/*/diff
    // ========================================================================

    describe('GET /api/workspaces/:id/git/branch-range/files/*/diff', () => {
        it('returns per-file diff when on feature branch', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockGetFileDiff.mockReturnValue(MOCK_FILE_DIFF);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files/src/index.ts/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe(MOCK_FILE_DIFF);
            expect(data.path).toBe('src/index.ts');
            expect(mockGetFileDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, 'origin/main', 'HEAD', 'src/index.ts', {
                contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal),
            });
        });

        it('returns empty diff when on default branch', async () => {
            mockDetectCommitRange.mockReturnValue(null);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files/src/index.ts/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe('');
            expect(data.path).toBe('src/index.ts');
        });

        it('returns empty diff on git error', async () => {
            mockDetectCommitRange.mockImplementation(() => { throw new Error('git error'); });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files/src/index.ts/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe('');
            expect(data.path).toBe('src/index.ts');
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/${UNKNOWN_WORKSPACE}/git/branch-range/files/src/index.ts/diff`);
            expect(res.status).toBe(404);
        });

        it('handles file paths with slashes', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockGetFileDiff.mockReturnValue('diff content');

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files/src/utils/helper.ts/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.path).toBe('src/utils/helper.ts');
            expect(mockGetFileDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, 'origin/main', 'HEAD', 'src/utils/helper.ts', {
                contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal),
            });
        });

        it('handles URL-encoded file paths', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            mockGetFileDiff.mockReturnValue('diff content');

            const encodedPath = encodeURIComponent('src/my file.ts');
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files/${encodedPath}/diff`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.path).toBe('src/my file.ts');
            expect(mockGetFileDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, 'origin/main', 'HEAD', 'src/my file.ts', {
                contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal),
            });
        });
    });

    // ========================================================================
    // ?base= comparison base selector
    // ========================================================================

    describe('?base= query param', () => {
        const UPSTREAM_RANGE = {
            ...MOCK_RANGE,
            baseRef: 'origin/feature/foo',
            commitCount: 1,
            baseMode: 'upstream' as const,
        };

        it('passes baseMode upstream to detectCommitRange on the range endpoint', async () => {
            mockDetectCommitRange.mockReturnValue(UPSTREAM_RANGE);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?base=upstream`);
            expect(res.status).toBe(200);
            expect(mockDetectCommitRange).toHaveBeenCalledWith(WORKSPACE_ROOT, { baseMode: 'upstream', signal: expect.any(AbortSignal) });
            expect(res.json().baseRef).toBe('origin/feature/foo');
            expect(res.json().baseMode).toBe('upstream');
        });

        it('passes baseMode upstream on the files endpoint', async () => {
            mockDetectCommitRange.mockReturnValue(UPSTREAM_RANGE);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files?base=upstream`);
            expect(res.status).toBe(200);
            expect(mockDetectCommitRange).toHaveBeenCalledWith(WORKSPACE_ROOT, { baseMode: 'upstream', signal: expect.any(AbortSignal) });
        });

        it('passes baseMode upstream on the diff endpoint and diffs against the upstream ref', async () => {
            mockDetectCommitRange.mockReturnValue(UPSTREAM_RANGE);
            mockGetRangeDiff.mockReturnValue(MOCK_DIFF);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/diff?base=upstream`);
            expect(res.status).toBe(200);
            expect(mockDetectCommitRange).toHaveBeenCalledWith(WORKSPACE_ROOT, { baseMode: 'upstream', signal: expect.any(AbortSignal) });
            expect(mockGetRangeDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, 'origin/feature/foo', 'HEAD', expect.any(AbortSignal));
        });

        it('passes baseMode upstream on the per-file diff endpoint', async () => {
            mockDetectCommitRange.mockReturnValue(UPSTREAM_RANGE);
            mockGetFileDiff.mockReturnValue(MOCK_FILE_DIFF);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range/files/src/index.ts/diff?base=upstream`);
            expect(res.status).toBe(200);
            expect(mockDetectCommitRange).toHaveBeenCalledWith(WORKSPACE_ROOT, { baseMode: 'upstream', signal: expect.any(AbortSignal) });
            expect(mockGetFileDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, 'origin/feature/foo', 'HEAD', 'src/index.ts', {
                contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal),
            });
        });

        it('falls back to default-branch for an unknown base value', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?base=bogus`);
            expect(res.status).toBe(200);
            expect(mockDetectCommitRange).toHaveBeenCalledWith(WORKSPACE_ROOT, { baseMode: 'default-branch', signal: expect.any(AbortSignal) });
        });

        it('defaults to default-branch when base is absent', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(mockDetectCommitRange).toHaveBeenCalledWith(WORKSPACE_ROOT, { baseMode: 'default-branch', signal: expect.any(AbortSignal) });
        });

        it('caches each base mode separately', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            const first = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(first.json().baseRef).toBe('origin/main');

            mockDetectCommitRange.mockReturnValue(UPSTREAM_RANGE);
            const second = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?base=upstream`);
            expect(second.json().baseRef).toBe('origin/feature/foo');

            // The default-branch entry is still its own cached value, not the upstream one.
            mockDetectCommitRange.mockClear();
            const third = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            expect(third.json().baseRef).toBe('origin/main');
            expect(mockDetectCommitRange).not.toHaveBeenCalled();
        });

        it('refresh drops every base mode for the workspace', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range`);
            mockDetectCommitRange.mockReturnValue(UPSTREAM_RANGE);
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?base=upstream`);

            // Refreshing one mode wipes the other's cache too.
            mockDetectCommitRange.mockClear();
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?refresh=true`);
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?base=upstream`);
            expect(mockDetectCommitRange).toHaveBeenCalledTimes(2);
        });

        it('reports the fallback when upstream is unavailable and no range is found', async () => {
            mockDetectCommitRange.mockReturnValue(null);
            mockGetCurrentBranch.mockResolvedValue('local-only');
            mockResolveBaseRef.mockReturnValue({
                baseRef: 'origin/main',
                baseMode: 'default-branch',
                baseModeFallback: true,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-range?base=upstream`);
            expect(res.status).toBe(200);
            expect(res.json()).toEqual({
                onDefaultBranch: true,
                branchName: 'local-only',
                baseMode: 'default-branch',
                baseRef: 'origin/main',
                baseModeFallback: true,
            });
        });
    });

    // ========================================================================
    // Workspace IDs containing slashes (Unix absolute paths)
    // ========================================================================

    describe('Workspace IDs with path separators', () => {
        let unixServer: http.Server;
        let unixPort: number;
        const UNIX_WS_ID = '/home/user/my-project';
        const UNIX_WS_ROOT = '/home/user/my-project';

        beforeAll(async () => {
            const unixStore = createMockProcessStore();
            (unixStore.getWorkspaces as any).mockResolvedValue([
                { id: UNIX_WS_ID, name: 'Unix Repo', rootPath: UNIX_WS_ROOT },
            ]);

            const routes: Route[] = [];
            registerApiRoutes(routes, unixStore);
            registerGitRestRoutes(routes, { store: unixStore });
            const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
            unixServer = http.createServer(handleRequest);
            await new Promise<void>((resolve) => unixServer.listen(0, '127.0.0.1', resolve));
            unixPort = (unixServer.address() as any).port;
        });

        afterAll(async () => {
            await new Promise<void>((resolve) => unixServer.close(() => resolve()));
        });

        it('resolves /git/branch-range for a workspace ID that is a Unix absolute path', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            const encodedId = encodeURIComponent(UNIX_WS_ID);
            const res = await request(`http://127.0.0.1:${unixPort}/api/workspaces/${encodedId}/git/branch-range`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.commitCount).toBe(3);
        });

        it('resolves /git/branch-range/files for a workspace ID that is a Unix absolute path', async () => {
            mockDetectCommitRange.mockReturnValue(MOCK_RANGE);
            const encodedId = encodeURIComponent(UNIX_WS_ID);
            const res = await request(`http://127.0.0.1:${unixPort}/api/workspaces/${encodedId}/git/branch-range/files`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.files).toHaveLength(2);
        });
    });
});
