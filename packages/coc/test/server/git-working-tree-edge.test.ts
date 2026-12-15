/**
 * Section 8: Working Tree Operations
 * - GET /changes/files/binary-image.png/diff → binary diff string (no isBinary field in current API)
 * - GET /changes/files/new-untracked.txt/diff → shows full file content as added
 * - GET /changes/files/deleted.txt/diff → shows full file content as removed
 * - GitService.Run discard on a file with staged changes → success (delegates to service)
 * - GitService.Run unstage of a file not in index → service result (no-op or error)
 * - GitService.Run deleteUntracked on a tracked file → service error
 * - GitService.Run deleteUntracked on an untracked file → success
 * - GitService.Run stage with 0 files → no-op
 * - GitService.Run stage with a nonexistent file → partial success / error
 * - Concurrent GitService.Run stage calls → both complete without index corruption
 *
 * Mocks WorkingTreeService.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import * as path from 'path';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';
import { gitRun, withGitRpc } from './helpers/git-rpc';
import type { JsonObject } from '@bufbuild/protobuf';

// ============================================================================
// Mock WorkingTreeService
// ============================================================================

const mockGetAllChanges = vi.fn();
const mockStageFile = vi.fn();
const mockUnstageFile = vi.fn();
const mockDiscardChanges = vi.fn();
const mockDiscardAll = vi.fn();
const mockDeleteUntrackedFile = vi.fn();
const mockGetFileDiff = vi.fn();
const mockStageFiles = vi.fn();
const mockUnstageFiles = vi.fn();
const mockLoadWorkingTreePatch = vi.fn();
const mockRevertChange = vi.fn();

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return {
        ...actual,
        WorkingTreeService: vi.fn().mockImplementation(function () { return ({
            getAllChanges: mockGetAllChanges,
            stageFile: mockStageFile,
            unstageFile: mockUnstageFile,
            discardChanges: mockDiscardChanges,
            discardAll: mockDiscardAll,
            deleteUntrackedFile: mockDeleteUntrackedFile,
            getFileDiff: mockGetFileDiff,
            stageFiles: mockStageFiles,
            unstageFiles: mockUnstageFiles,
            revertChange: mockRevertChange,
        }); }),
        loadWorkingTreePatch: (...args: any[]) => mockLoadWorkingTreePatch(...args),
    };
});

// Mock child_process to prevent real git calls
vi.mock('child_process', function () { return ({
    execSync: vi.fn(),
    execFileSync: vi.fn(),
}); });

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

describe('Git Working Tree Edge Cases', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;

    const WORKSPACE_ID = 'ws-working-tree-edge';
    const WORKSPACE_ROOT = '/test/working-tree-repo';
    const OTHER_WORKSPACE_ID = 'ws-working-tree-other';
    const OTHER_WORKSPACE_ROOT = '/test/other-repo';

    const base = () => `http://127.0.0.1:${port}`;

    it('manual status reads require working-tree errors to propagate', async () => {
        mockGetAllChanges.mockRejectedValueOnce(new Error('Git status unavailable'));
        const response = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes?refresh=true`);
        expect(response.status).toBe(500);
        expect(mockGetAllChanges).toHaveBeenCalledWith(WORKSPACE_ROOT, { includeStats: true, throwOnError: true });
        expect(response.json()).not.toHaveProperty('changes');
    });

    beforeAll(async () => {
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Working Tree Repo', rootPath: WORKSPACE_ROOT },
            { id: OTHER_WORKSPACE_ID, name: 'Other Repo', rootPath: OTHER_WORKSPACE_ROOT },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store);
        registerGitRestRoutes(routes, { store: store });
        const handleRequest = withGitRpc(createRouter({ routes, spaHtml: '<html></html>' }), { store });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        mockGetAllChanges.mockReset();
        mockStageFile.mockReset();
        mockUnstageFile.mockReset();
        mockDiscardChanges.mockReset();
        mockDiscardAll.mockReset();
        mockDeleteUntrackedFile.mockReset();
        mockGetFileDiff.mockReset();
        mockStageFiles.mockReset();
        mockUnstageFiles.mockReset();
        mockLoadWorkingTreePatch.mockReset();
        mockRevertChange.mockReset();
    });

    describe('GitService.Run revert', () => {
        const STAGED = 'CHANGE_STAGE_STAGED';
        const revert = (workspaceId: string, value: JsonObject) => gitRun(base(), workspaceId, { revert: value });

        it('reverts in the addressed workspace and maps client status letters back to service statuses', async () => {
            mockRevertChange.mockResolvedValue({ success: true });
            const path = `${OTHER_WORKSPACE_ROOT}/b2.txt`;
            const res = await revert(OTHER_WORKSPACE_ID, {
                path, stage: STAGED,
                expected: [{ path, stage: STAGED, status: 'R', oldPath: `${OTHER_WORKSPACE_ROOT}/b.txt` }],
            });

            expect(res.status).toBe(200);
            expect(res.run.success).toBe(true);
            expect(mockRevertChange).toHaveBeenCalledTimes(1);
            expect(mockRevertChange).toHaveBeenCalledWith(OTHER_WORKSPACE_ROOT, {
                filePath: path, stage: 'staged',
                expected: [{ filePath: path, stage: 'staged', status: 'renamed', originalPath: `${OTHER_WORKSPACE_ROOT}/b.txt` }],
            });
        });

        it('returns the service refusal unchanged', async () => {
            mockRevertChange.mockResolvedValue({ success: false, error: 'This file changed since the list was loaded. Refresh and try again.' });
            const path = `${WORKSPACE_ROOT}/a.txt`;
            const res = await revert(WORKSPACE_ID, { path, stage: 'CHANGE_STAGE_UNSTAGED', expected: [{ path, stage: 'CHANGE_STAGE_UNSTAGED', status: 'M' }] });
            expect(res.run.success).toBe(false);
            expect(res.run.message).toMatch(/changed since/);
        });

        it.each([
            ['another workspace', `${OTHER_WORKSPACE_ROOT}/a.txt`],
            ['a parent directory', `${WORKSPACE_ROOT}/../escape.txt`],
            ['the root itself', WORKSPACE_ROOT],
        ])('rejects a path in %s without calling the service', async (_label, path) => {
            const res = await revert(WORKSPACE_ID, { path, stage: 'CHANGE_STAGE_UNTRACKED', expected: [{ path, stage: 'CHANGE_STAGE_UNTRACKED', status: '?' }] });
            expect(res.status).toBe(400);
            expect(res.code).toBe('invalid_argument');
            expect(mockRevertChange).not.toHaveBeenCalled();
        });

        it('rejects a rename original outside the workspace', async () => {
            const path = `${WORKSPACE_ROOT}/b2.txt`;
            const res = await revert(WORKSPACE_ID, {
                path, stage: STAGED, expected: [{ path, stage: STAGED, status: 'R', oldPath: '/etc/passwd' }],
            });
            expect(res.status).toBe(400);
            expect(mockRevertChange).not.toHaveBeenCalled();
        });

        it.each([
            ['no expected rows', { path: `${WORKSPACE_ROOT}/a.txt`, stage: STAGED }],
            ['an unknown stage', { path: `${WORKSPACE_ROOT}/a.txt`, stage: 'index', expected: [] }],
            ['a malformed row', { path: `${WORKSPACE_ROOT}/a.txt`, stage: STAGED, expected: [{ filePath: 1 }] }],
        ])('rejects %s', async (_label, value) => {
            const res = await revert(WORKSPACE_ID, value as JsonObject);
            expect(res.status).toBe(400);
            expect(mockRevertChange).not.toHaveBeenCalled();
        });
    });

    // ========================================================================
    // Section 8: Working Tree Diff Edge Cases
    // ========================================================================

    describe('GET /api/workspaces/:id/git/changes/files/*/diff — binary and special files', () => {
        it('returns binary diff string for binary files (git output includes "Binary files differ")', async () => {
            // git diff for binary files emits "Binary files a/X and b/X differ"
            const binaryDiffOutput = 'Binary files a/binary-image.png and b/binary-image.png differ';
            mockLoadWorkingTreePatch.mockResolvedValue({ content: { raw: binaryDiffOutput } });

            const filePath = encodeURIComponent('binary-image.png');
            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff`,
            );

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toBe(binaryDiffOutput);
            expect(data.path).toBe('binary-image.png');
        });

        it('returns diff showing all content as added for new untracked file', async () => {
            const untrackedDiff = `diff --git a/new-untracked.txt b/new-untracked.txt
new file mode 100644
--- /dev/null
+++ b/new-untracked.txt
@@ -0,0 +1,3 @@
+line 1
+line 2
+line 3`;
            mockLoadWorkingTreePatch.mockResolvedValue({ content: { raw: untrackedDiff } });

            const filePath = encodeURIComponent('new-untracked.txt');
            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff`,
            );

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toContain('+line 1');
            expect(data.diff).toContain('new file mode');
        });

        it('returns diff showing all content as removed for deleted file', async () => {
            const deletedDiff = `diff --git a/deleted.txt b/deleted.txt
deleted file mode 100644
--- a/deleted.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-old content
-more old content`;
            mockLoadWorkingTreePatch.mockResolvedValue({ content: { raw: deletedDiff } });

            const filePath = encodeURIComponent('deleted.txt');
            const res = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff`,
            );

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.diff).toContain('-old content');
            expect(data.diff).toContain('deleted file mode');
        });
    });

    describe('GitService.Run discard', () => {
        it('discards staged-only changes (delegates entirely to service)', async () => {
            mockDiscardChanges.mockResolvedValue({ success: true });

            const res = await gitRun(base(), WORKSPACE_ID, { discard: { paths: ['src/staged-only.ts'] } });

            expect(res.status).toBe(200);
            expect(res.run.success).toBe(true);
            expect(mockDiscardChanges).toHaveBeenCalledWith(WORKSPACE_ROOT, path.join(WORKSPACE_ROOT, 'src/staged-only.ts'));
        });

        it('rejects a missing path', async () => {
            const res = await gitRun(base(), WORKSPACE_ID, { discard: { paths: [] } });
            expect(res.status).toBe(400);
            expect(mockDiscardChanges).not.toHaveBeenCalled();
        });
    });

    describe('GitService.Run discardAll', () => {
        it('discards the whole working tree and reports the count', async () => {
            mockDiscardAll.mockResolvedValue({ success: true, discarded: 4, errors: [] });

            const res = await gitRun(base(), WORKSPACE_ID, { discardAll: {} });

            expect(res.status).toBe(200);
            expect(res.run).toMatchObject({ success: true, fileCount: 4, errors: [] });
            expect(mockDiscardAll).toHaveBeenCalledWith(WORKSPACE_ROOT);
        });

        it('passes through partial failures without hiding them', async () => {
            mockDiscardAll.mockResolvedValue({
                success: false,
                discarded: 2,
                errors: ['delete /repo/locked.log: EPERM: operation not permitted'],
            });

            const res = await gitRun(base(), WORKSPACE_ID, { discardAll: {} });

            // The service result is answered (not an error) so the UI can surface it.
            expect(res.status).toBe(200);
            expect(res.run.success).toBe(false);
            expect(res.run.fileCount).toBe(2);
            expect(res.run.errors).toHaveLength(1);
            expect(res.run.errors[0]).toContain('EPERM');
        });

        it('answers NotFound for an unknown repo', async () => {
            const res = await gitRun(base(), 'ws-does-not-exist', { discardAll: {} });

            expect(res.status).toBe(404);
            expect(res.code).toBe('not_found');
            expect(mockDiscardAll).not.toHaveBeenCalled();
        });
    });

    describe('GitService.Run unstage', () => {
        it('returns service result when unstaging a file not in the index', async () => {
            mockUnstageFile.mockResolvedValue({
                success: false,
                error: 'pathspec did not match any files',
            });

            const res = await gitRun(base(), WORKSPACE_ID, { unstage: { paths: ['not-in-index.ts'] } });

            expect(res.status).toBe(200);
            expect(res.run.success).toBe(false);
            expect(res.run.message).toContain('pathspec');
        });

        it('rejects a blank path', async () => {
            const res = await gitRun(base(), WORKSPACE_ID, { unstage: { paths: [''] } });
            expect(res.status).toBe(400);
        });
    });

    describe('GitService.Run deleteUntracked', () => {
        it('returns error when attempting to delete a tracked file', async () => {
            mockDeleteUntrackedFile.mockResolvedValue({
                success: false,
                error: 'Cannot delete tracked file: src/tracked.ts',
            });

            const res = await gitRun(base(), WORKSPACE_ID, { deleteUntracked: { paths: ['src/tracked.ts'] } });

            expect(res.status).toBe(200);
            expect(res.run.success).toBe(false);
            expect(res.run.message).toContain('tracked');
        });

        it('deletes untracked file successfully', async () => {
            mockDeleteUntrackedFile.mockResolvedValue({ success: true });

            const res = await gitRun(base(), WORKSPACE_ID, { deleteUntracked: { paths: ['temp-untracked.log'] } });

            expect(res.status).toBe(200);
            expect(res.run.success).toBe(true);
            expect(mockDeleteUntrackedFile).toHaveBeenCalledWith(WORKSPACE_ROOT, path.join(WORKSPACE_ROOT, 'temp-untracked.log'));
        });

        it('rejects a missing path', async () => {
            const res = await gitRun(base(), WORKSPACE_ID, { deleteUntracked: { paths: [] } });
            expect(res.status).toBe(400);
        });
    });

    describe('GitService.Run stage with several paths', () => {
        it('answers a no-op for an empty path list', async () => {
            mockStageFiles.mockResolvedValue({ success: true, staged: 0, errors: [] });

            const res = await gitRun(base(), WORKSPACE_ID, { stage: { paths: [] } });

            expect(res.status).toBe(200);
            expect(res.run.fileCount).toBe(0);
        });

        it('reports partial success when some files in batch do not exist', async () => {
            mockStageFiles.mockResolvedValue({
                success: true,
                staged: 2,
                errors: ['nonexistent.ts: pathspec did not match any files'],
            });

            const res = await gitRun(base(), WORKSPACE_ID, { stage: { paths: ['src/a.ts', 'src/b.ts', 'nonexistent.ts'] } });

            expect(res.status).toBe(200);
            expect(res.run.fileCount).toBe(2);
            expect(res.run.errors).toHaveLength(1);
        });

        it('stages all files in a large batch', async () => {
            const manyFiles = Array.from({ length: 50 }, (_, i) => `src/file${i}.ts`);
            mockStageFiles.mockResolvedValue({ success: true, staged: 50, errors: [] });

            const res = await gitRun(base(), WORKSPACE_ID, { stage: { paths: manyFiles } });

            expect(res.status).toBe(200);
            expect(res.run.fileCount).toBe(50);
            expect(res.run.errors).toHaveLength(0);
            expect(mockStageFiles).toHaveBeenCalledWith(WORKSPACE_ROOT, manyFiles.map(f => path.join(WORKSPACE_ROOT, f)));
        });

        it('rejects paths that are not a list', async () => {
            const res = await gitRun(base(), WORKSPACE_ID, { stage: { paths: 'not-an-array' } });

            expect(res.status).toBe(400);
        });
    });

    describe('concurrent GitService.Run stage', () => {
        it('handles two simultaneous stage requests without returning errors for either', async () => {
            mockStageFile.mockResolvedValue({ success: true });

            const [res1, res2] = await Promise.all([
                gitRun(base(), WORKSPACE_ID, { stage: { paths: ['src/file1.ts'] } }),
                gitRun(base(), WORKSPACE_ID, { stage: { paths: ['src/file2.ts'] } }),
            ]);

            expect(res1.status).toBe(200);
            expect(res2.status).toBe(200);
            expect(res1.run.success).toBe(true);
            expect(res2.run.success).toBe(true);
            // Both stage calls complete — index is not corrupted (both calls are honored)
            expect(mockStageFile).toHaveBeenCalledTimes(2);
        });
    });

    describe('GET /api/workspaces/:id/git/changes — all changes', () => {
        it('returns all working tree changes', async () => {
            mockGetAllChanges.mockResolvedValue([
                { filePath: `${WORKSPACE_ROOT}/src/a.ts`, status: 'modified', stage: 'unstaged' },
                { filePath: `${WORKSPACE_ROOT}/src/b.ts`, status: 'added', stage: 'staged' },
            ]);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes`);

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.changes).toHaveLength(2);
        });

        it('returns 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/ws-does-not-exist/git/changes`);

            expect(res.status).toBe(404);
        });
    });
});
