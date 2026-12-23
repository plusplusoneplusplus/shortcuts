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
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';
import { forgetGitReads } from '@plusplusoneplusplus/coc-native';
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
        loadCommitFiles: async (root: string, commit: string, timeout: number) =>
            (await mockGitCommitFiles(root, commit, { timeout })).files,
        loadCommitShowPatch: async (root: string, commit: string, file?: string, options?: { contextLines?: number; maxLines?: number }) => {
            const { loadNativeGit } = await vi.importActual<typeof import('@plusplusoneplusplus/coc-native')>('@plusplusoneplusplus/coc-native');
            const native = loadNativeGit();
            const args = await native.prepareGitRevisionPatch('show', commit, undefined, file, options?.contextLines);
            return native.processGitPatch(await mockForgeExecGit(args, root, {}), options?.maxLines);
        },
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            getCurrentBranch: vi.fn(async (...args: any[]) => mockGetCurrentBranch(...args)),
            detectCommitRange: vi.fn(),
        }); }),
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
        detectRemoteUrl: vi.fn(async () => undefined),
        // execGitArgsAsync delegates to forge execGitAsync.
        execGitAsync: async (...args: any[]) => mockForgeExecGit(...args),
        BranchService: vi.fn().mockImplementation(function () { return ({
            getBranchStatus: vi.fn(async (...args: any[]) => mockGetBranchStatus(...args)),
            getRepositoryStatus: vi.fn(async (...args: any[]) => mockGetRepositoryStatus(...args)),
            hasUncommittedChanges: vi.fn(async (...args: any[]) => mockHasUncommittedChanges(...args)),
            exportCommitPatch: vi.fn(async (...args: any[]) => mockExportCommitPatch(...args)),
            exportCommitPatches: vi.fn(async (...args: any[]) => mockExportCommitPatches(...args)),
            applyCommitPatch: vi.fn(async (...args: any[]) => mockApplyCommitPatch(...args)),
            getRepoState: vi.fn((...args: any[]) => mockGetRepoState(...args)),
        }); }),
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
        execGit: (...args: any[]) => mockForgeExecGit(...args),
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
        registerGitRestRoutes(routes, { store: store, dataDir: tmpDir, getWsServer: () => ({ broadcastGitChanged: mockBroadcastGitChanged }) as any });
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
        forgetGitReads();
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
    // POST /api/workspaces/:id/git/patch/export
    // ========================================================================

    describe('POST /api/workspaces/:id/git/patch/export', () => {
        const fullHash = 'abcdef1234567890abcdef1234567890abcdef12';

        it('returns a format-patch payload with source commit and workspace metadata', async () => {
            mockExportCommitPatches.mockResolvedValue({
                success: true,
                patch: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Add portable patch export\n',
                commits: [{
                    commitHash: fullHash,
                    subject: 'Add portable patch export',
                    authorName: 'Patch Author',
                    authorEmail: 'patch-author@example.test',
                    authorDate: '2026-06-04T04:00:00+00:00',
                    patch: '',
                }],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hashes: ['abcdef1'] }),
            });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data).toMatchObject({
                sourceWorkspace: { id: WORKSPACE_ID, name: 'Test Repo' },
                sourceCommit: {
                    hash: fullHash,
                    subject: 'Add portable patch export',
                    author: { name: 'Patch Author', email: 'patch-author@example.test' },
                },
                normalizedSourceRemoteUrl: 'example.com/org/repo',
                sourceRepoName: 'repo',
                patch: {
                    format: 'format-patch',
                    body: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Add portable patch export\n',
                },
            });
            expect(new Date(data.sourceCommit.author.date).toISOString()).toBe('2026-06-04T04:00:00.000Z');
            expect(mockExportCommitPatches).toHaveBeenCalledWith(WORKSPACE_ROOT, ['abcdef1']);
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
            mockExportCommitPatches.mockResolvedValue({ success: false, error: 'fatal: bad object deadbeef' });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hashes: ['deadbeef'] }),
            });

            expect(res.status).toBe(404);
            expect(res.json().error).toBe('Commit not found');
        });

        it('does not leak source root paths or remote credentials in the payload', async () => {
            mockExportCommitPatches.mockResolvedValue({
                success: true,
                patch: 'From abcdef1234567890 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Avoid leaking local paths\n',
                commits: [{
                    commitHash: fullHash,
                    subject: 'Avoid leaking local paths',
                    authorName: 'Patch Author',
                    authorEmail: 'patch-author@example.test',
                    authorDate: '2026-06-04T04:00:00+00:00',
                    patch: '',
                }],
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/patch/export`, {
                method: 'POST',
                body: JSON.stringify({ hashes: ['abcdef1'] }),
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
                targetWorkspace: { id: WORKSPACE_ID },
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
                                date: '2026-06-04T04:01:00.000Z',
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
});
