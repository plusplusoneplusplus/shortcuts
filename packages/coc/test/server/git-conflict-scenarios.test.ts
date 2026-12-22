/**
 * Section 1: Merge Conflicts
 * - GitService.Run merge with conflicting branches
 * - Conflict response body with conflicting files
 * - GET /branch-status after conflict → merging state
 * - Run reset (hard) after failed merge → working tree restored
 *
 * Section 2: Rebase and Cherry-Pick Conflicts
 * - Run rebaseAutosquash failure stored in ops store
 * - Run cherryPick happy path → success
 * - Run cherryPick with conflicts → { success: false, conflicts: true }
 * - Run cherryPick nonexistent sha → { success: false }
 * - Run cherryPick with no shas → InvalidArgument
 *
 * Mocks BranchService and child_process.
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
import { gitRun, withGitRpc } from './helpers/git-rpc';
import type { JsonObject } from '@bufbuild/protobuf';

// ============================================================================
// Mock BranchService
// ============================================================================

const mockGetBranchStatus = vi.fn();
const mockHasUncommittedChanges = vi.fn();
const mockGetLocalBranches = vi.fn();
const mockGetLocalBranchesPaginated = vi.fn();
const mockGetRemoteBranchesPaginated = vi.fn();
const mockMergeBranch = vi.fn();
const mockCherryPick = vi.fn();
const mockRebaseAutosquash = vi.fn();
const mockStashChanges = vi.fn();
const mockPopStash = vi.fn();
const mockSwitchBranch = vi.fn();
const mockDeleteBranch = vi.fn();
const mockRenameBranch = vi.fn();
const mockCreateBranch = vi.fn();
const mockPush = vi.fn();
const mockPull = vi.fn();
const mockFetch = vi.fn();

const mockForgeExecGit = vi.fn();

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        execGit: (...args: any[]) => mockForgeExecGit(...args),
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            getCurrentBranch: vi.fn().mockResolvedValue('main'),
            detectCommitRange: vi.fn(),
        }); }),
    };
});

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        execGitAsync: (...args: any[]) => Promise.resolve(mockForgeExecGit(...args)),
        BranchService: vi.fn().mockImplementation(function () { return ({
            getBranchStatus: vi.fn(async (...args: any[]) => mockGetBranchStatus(...args)),
            hasUncommittedChanges: vi.fn(async (...args: any[]) => mockHasUncommittedChanges(...args)),
            // The branch-status route reads one status and derives the dirty
            // flag from it, so `dirty` has to track whatever a case set on
            // `mockHasUncommittedChanges` or every dirty assertion goes vacuous.
            getRepositoryStatus: vi.fn(async (...args: any[]) => ({
                branch: 'main', isDetached: false, dirty: Boolean(await mockHasUncommittedChanges(...args)),
                ahead: 0, behind: 0, unborn: false,
            })),
            getLocalBranches: mockGetLocalBranches,
            getLocalBranchesPaginated: mockGetLocalBranchesPaginated,
            getRemoteBranchesPaginated: mockGetRemoteBranchesPaginated,
            mergeBranch: mockMergeBranch,
            cherryPick: mockCherryPick,
            rebaseAutosquash: mockRebaseAutosquash,
            stashChanges: mockStashChanges,
            popStash: mockPopStash,
            switchBranch: mockSwitchBranch,
            deleteBranch: mockDeleteBranch,
            renameBranch: mockRenameBranch,
            createBranch: mockCreateBranch,
            push: mockPush,
            pull: mockPull,
            fetch: mockFetch,
        }); }),
    };
});

// Mock child_process to prevent real git calls
const mockExecSync = vi.fn();
vi.mock('child_process', function () { return ({
    execSync: (...args: any[]) => mockExecSync(...args),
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

describe('Git Conflict Scenarios', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-conflict-test';
    const WORKSPACE_ROOT = '/test/conflict-repo';

    const base = () => `http://127.0.0.1:${port}`;
    /** One GitService.Run call; `json()` is its answer. */
    const call = async (workspaceId: string, op: JsonObject) => {
        const reply = await gitRun(base(), workspaceId, op);
        return { ...reply, json: () => reply.run as any };
    };

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-conflict-test-'));
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Conflict Repo', rootPath: WORKSPACE_ROOT },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store, undefined, tmpDir);
        registerGitRestRoutes(routes, { store: store, dataDir: tmpDir });
        const handleRequest = withGitRpc(createRouter({ routes, spaHtml: '<html></html>' }), { store, dataDir: tmpDir });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    beforeEach(() => {
        mockGetBranchStatus.mockReset();
        mockHasUncommittedChanges.mockReset();
        mockGetLocalBranches.mockReset();
        mockMergeBranch.mockReset();
        mockCherryPick.mockReset();
        mockRebaseAutosquash.mockReset();
        mockExecSync.mockReset();
        mockForgeExecGit.mockReset();
        mockForgeExecGit.mockReturnValue('');
        // Sensible defaults
        mockHasUncommittedChanges.mockReturnValue(false);
        mockGetLocalBranches.mockReturnValue([{ name: 'main', isCurrent: true, isRemote: false }]);
        mockGetBranchStatus.mockReturnValue({ name: 'main', isDetached: false, ahead: 0, behind: 0, hasUncommittedChanges: false });
    });

    // ========================================================================
    // Section 1: Merge Conflicts
    // ========================================================================

    describe('GitService.Run merge — merge conflicts', () => {
        it('returns service result with conflicting file list on merge conflict', async () => {
            mockMergeBranch.mockResolvedValue({
                success: false,
                error: 'MERGE_CONFLICT',
                conflicts: ['src/file.txt', 'src/utils.ts'],
            });

            const res = await call(WORKSPACE_ID, { merge: 'feature' });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.success).toBe(false);
            expect(data.message).toBe('MERGE_CONFLICT');
            expect(data.conflicts).toBe(true);
            expect(data.conflictPaths).toEqual(['src/file.txt', 'src/utils.ts']);
        });

        it('rejects a missing branch', async () => {
            const res = await call(WORKSPACE_ID, { merge: '' });

            expect(res.status).toBe(400);
        });

        it('returns success when merge completes without conflict', async () => {
            mockMergeBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { merge: 'clean-feature' });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
        });

        it('answers NotFound for an unknown repo', async () => {
            const res = await call('nonexistent-ws', { merge: 'feature' });

            expect(res.status).toBe(404);
        });
    });

    describe('GET /api/workspaces/:id/git/branch-status after conflict — merging state', () => {
        it('reflects merging state when service returns merging=true', async () => {
            mockHasUncommittedChanges.mockReturnValue(true);
            mockGetBranchStatus.mockReturnValue({
                name: 'main',
                isDetached: false,
                ahead: 0,
                behind: 0,
                hasUncommittedChanges: true,
                merging: true,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.merging).toBe(true);
            expect(data.hasUncommittedChanges).toBe(true);
        });
    });

    describe('GitService.Run reset after merge conflict', () => {
        it('hard-reset after failed merge restores working tree', async () => {
            const res = await call(WORKSPACE_ID, { reset: { sha: 'HEAD', mode: 'RESET_MODE_HARD' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockForgeExecGit).toHaveBeenCalledWith(
                ['reset', '--hard', 'HEAD'],
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });
    });

    // ========================================================================
    // Section 2: Rebase and Cherry-Pick Conflicts
    // ========================================================================

    describe('GitService.Run rebaseAutosquash — rebase failures', () => {
        it('stores failed status in ops store when rebase fails with conflict', async () => {
            mockRebaseAutosquash.mockResolvedValue({
                success: false,
                error: 'REBASE_CONFLICT: conflict in src/index.ts',
            });

            const startRes = await call(WORKSPACE_ID, { rebaseAutosquash: {} });

            expect(startRes.status).toBe(200);
            const { jobId } = startRes.json();
            expect(typeof jobId).toBe('string');

            // Wait for background job to complete
            await new Promise(resolve => setTimeout(resolve, 300));

            const jobRes = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/${jobId}`);
            expect(jobRes.status).toBe(200);
            const job = jobRes.json();
            expect(job.status).toBe('failed');
            expect(job.error).toContain('REBASE_CONFLICT');
        });

        it('branch-status after rebase failure reflects rebasing state when service sets it', async () => {
            mockHasUncommittedChanges.mockReturnValue(true);
            mockGetBranchStatus.mockReturnValue({
                name: 'main',
                isDetached: false,
                ahead: 0,
                behind: 0,
                hasUncommittedChanges: true,
                rebasing: true,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.rebasing).toBe(true);
        });

        it('stores success status when rebase completes cleanly', async () => {
            mockRebaseAutosquash.mockResolvedValue({ success: true });

            const startRes = await call(WORKSPACE_ID, { rebaseAutosquash: {} });

            expect(startRes.status).toBe(200);
            const { jobId } = startRes.json();

            await new Promise(resolve => setTimeout(resolve, 300));

            const jobRes = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/${jobId}`);
            const job = jobRes.json();
            expect(job.status).toBe('success');
        });
    });

    describe('GitService.Run cherryPick', () => {
        it('answers success when cherry-pick applies commit successfully', async () => {
            mockCherryPick.mockResolvedValue({
                success: true,
                conflicts: false,
                message: 'applied abc1234',
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['abc1234ef567890'] } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockCherryPick).toHaveBeenCalledWith(WORKSPACE_ROOT, 'abc1234ef567890', {
                hashes: undefined,
                targetBranch: undefined,
            });
        });

        it('passes target branch and hash list to the cherry-pick service', async () => {
            mockGetLocalBranches.mockReturnValue([
                { name: 'main', isCurrent: true, isRemote: false },
                { name: 'release', isCurrent: false, isRemote: false },
            ]);
            mockCherryPick.mockResolvedValue({
                success: true,
                conflicts: false,
                message: 'applied commits',
                targetBranch: 'release',
                originalBranch: 'main',
                appliedHashes: ['older123', 'newer456'],
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['older123', 'newer456'], targetBranch: 'release' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({
                success: true,
                targetBranch: 'release',
                originalBranch: 'main',
                appliedShas: ['older123', 'newer456'],
            });
            expect(mockCherryPick).toHaveBeenCalledWith(WORKSPACE_ROOT, 'newer456', {
                hashes: ['older123', 'newer456'],
                targetBranch: 'release',
            });
        });

        it('answers a non-conflict failure when cherry-pick to branch is blocked by a dirty working tree', async () => {
            mockGetLocalBranches.mockReturnValue([
                { name: 'main', isCurrent: true, isRemote: false },
                { name: 'release', isCurrent: false, isRemote: false },
            ]);
            mockCherryPick.mockResolvedValue({
                success: false,
                conflicts: false,
                dirty: true,
                message: 'Working tree must be clean before atomic cherry-picking. Please commit or stash your changes.',
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['abc1234'], targetBranch: 'release' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({
                success: false,
                conflicts: false,
                message: 'Working tree must be clean before atomic cherry-picking. Please commit or stash your changes.',
            });
        });

        it('rejects non-local target branches before invoking cherry-pick', async () => {
            mockGetLocalBranches.mockReturnValue([
                { name: 'main', isCurrent: true, isRemote: false },
            ]);

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['abc1234'], targetBranch: 'origin/release' } });

            expect(res.status).toBe(400);
            expect(res.message).toContain('local branch');
            expect(mockCherryPick).not.toHaveBeenCalled();
        });

        it('answers conflicts when cherry-pick produces conflicts', async () => {
            mockCherryPick.mockResolvedValue({
                success: false,
                conflicts: true,
                message: 'CONFLICT (content): Merge conflict in src/index.ts',
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['conflicting1234'] } });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.success).toBe(false);
            expect(data.conflicts).toBe(true);
            expect(data.message).toContain('CONFLICT');
        });

        it('answers a failure when cherry-pick fails for a non-conflict reason', async () => {
            // e.g., nonexistent commit hash or already-applied commit
            mockCherryPick.mockResolvedValue({
                success: false,
                conflicts: false,
                message: "fatal: bad object 'nonexistent'",
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['nonexistent000'] } });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data).toMatchObject({ success: false, conflicts: false });
            expect(data.message).toContain('Cherry-pick failed');
        });

        it('rejects a missing sha list', async () => {
            const res = await call(WORKSPACE_ID, { cherryPick: {} });

            expect(res.status).toBe(400);
        });

        it('answers a non-conflict failure for an already-applied commit (empty commit, no changes)', async () => {
            // git cherry-pick of an already-applied commit is not a conflict —
            // service returns success: false, conflicts: false
            mockCherryPick.mockResolvedValue({
                success: false,
                conflicts: false,
                message: 'The previous cherry-pick is now empty, possibly due to conflict resolution.',
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['alreadyapplied'] } });

            // Documented behavior: already-applied commit is a plain failure, not a conflict.
            expect(res.json()).toMatchObject({ success: false, conflicts: false });
        });

        it('answers conflicts when cherry-picking onto a branch produces staged conflicts', async () => {
            // Cherry-pick onto dirty/conflicting state → service signals conflicts
            mockCherryPick.mockResolvedValue({
                success: false,
                conflicts: true,
                message: 'Cherry-pick resulted in conflicts',
            });

            const res = await call(WORKSPACE_ID, { cherryPick: { shas: ['abc1234'] } });

            expect(res.json()).toMatchObject({ success: false, conflicts: true });
        });

        it('answers NotFound for an unknown repo', async () => {
            const res = await call('ws-does-not-exist', { cherryPick: { shas: ['abc1234'] } });

            expect(res.status).toBe(404);
        });
    });
});
