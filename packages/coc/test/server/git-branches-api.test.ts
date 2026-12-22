/**
 * Tests for branch management:
 * - GET /api/workspaces/:id/git/branches, /branch-status, /repo-state, /ops/*
 * - POST /api/workspaces/:id/git/rebase-reorder
 * - GitService.Run: branchCreate, branchSwitch, branchRename, branchDelete,
 *   push (whole branch or up to a sha), pull, fetch, merge, stash, stashPop,
 *   reset, rebaseAutosquash, continueOperation, abortOperation, reword
 *
 * Uses mocked BranchService via vi.mock to avoid actual git calls.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { GitOpsStore } from '@plusplusoneplusplus/coc-native';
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

const mockGetLocalBranchesPaginated = vi.fn();
const mockGetRemoteBranchesPaginated = vi.fn();
const mockGetBranchStatus = vi.fn();
/** The single status read the branch-status route makes. */
const mockGetRepositoryStatus = vi.fn();
const mockCreateBranch = vi.fn();
const mockSwitchBranch = vi.fn();
const mockDeleteBranch = vi.fn();
const mockRenameBranch = vi.fn();
const mockPush = vi.fn();
const mockPull = vi.fn();
const mockPullCurrentBranch = vi.fn();
const mockFetch = vi.fn();
const mockFetchCurrentBranch = vi.fn();
const mockMergeBranch = vi.fn();
const mockStashChanges = vi.fn();
const mockPopStash = vi.fn();
const mockRebaseAutosquash = vi.fn();
const mockGetRepoState = vi.fn();
const mockRebaseContinue = vi.fn();
const mockRebaseAbort = vi.fn();
const mockMergeContinue = vi.fn();
const mockMergeAbort = vi.fn();
const mockRewordCommit = vi.fn();
const mockPushUpTo = vi.fn();

// Mock queue bridge for AI-enqueued tasks (e.g. rebase-reorder)
const mockBridgeEnqueue = vi.fn();
const mockBridgeOn = vi.fn();
const mockBridgeOff = vi.fn();
const mockBridge = {
    enqueue: mockBridgeEnqueue,
    on: mockBridgeOn,
    off: mockBridgeOff,
    executeFollowUp: vi.fn(),
    isSessionAlive: vi.fn(async () => true),
};

const mockForgeExecGit = vi.fn();

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        execGit: (...args: any[]) => mockForgeExecGit(...args),
    };
});

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        execGitAsync: (...args: any[]) => Promise.resolve(mockForgeExecGit(...args)),
        detectRemoteUrl: vi.fn(async () => undefined),
        BranchService: vi.fn().mockImplementation(function () { return ({
            getLocalBranchesPaginated: mockGetLocalBranchesPaginated,
            getRemoteBranchesPaginated: mockGetRemoteBranchesPaginated,
            getBranchStatus: vi.fn(async (...args: any[]) => mockGetBranchStatus(...args)),
            getRepositoryStatus: vi.fn(async (...args: any[]) => mockGetRepositoryStatus(...args)),
            createBranch: mockCreateBranch,
            switchBranch: mockSwitchBranch,
            deleteBranch: mockDeleteBranch,
            renameBranch: mockRenameBranch,
            push: mockPush,
            pull: mockPull,
            pullCurrentBranch: mockPullCurrentBranch,
            fetch: mockFetch,
            fetchCurrentBranch: mockFetchCurrentBranch,
            mergeBranch: mockMergeBranch,
            stashChanges: mockStashChanges,
            popStash: mockPopStash,
            rebaseAutosquash: mockRebaseAutosquash,
            getRepoState: mockGetRepoState,
            rebaseContinue: mockRebaseContinue,
            rebaseAbort: mockRebaseAbort,
            mergeContinue: mockMergeContinue,
            mergeAbort: mockMergeAbort,
            rewordCommit: mockRewordCommit,
            pushUpTo: mockPushUpTo,
        }); }),
    };
});

// Mock child_process to prevent real git calls from other routes
const mockExecSync = vi.fn();
vi.mock('child_process', function () { return ({
    execSync: (...args: any[]) => mockExecSync(...args),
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

/** GitService carries branch dates as timestamps, so they come back as ISO strings. */
function isoDates<T extends { branches: Array<{ lastCommitDate?: string }> }>(result: T): T {
    return { ...result, branches: result.branches.map(b => b.lastCommitDate ? { ...b, lastCommitDate: new Date(b.lastCommitDate).toISOString() } : b) };
}

describe('Git Branches API endpoints', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-branch-test';
    const WORKSPACE_ROOT = '/test/repo';

    const base = () => `http://127.0.0.1:${port}`;
    /** One GitService.Run call; `json()` is its answer. */
    const call = async (workspaceId: string, op: JsonObject) => {
        const reply = await gitRun(base(), workspaceId, op);
        return { ...reply, json: () => reply.run as any };
    };

    /**
     * Wait for a background git op to reach a terminal state.
     *
     * `GitOperationRunner.start` returns the job ID before `run()` settles, so a
     * fixed sleep races the runner on a loaded CI machine: the assertion reads
     * `running`, and the leftover job then trips the 409 "already running" guard
     * in the *next* test, whose POST comes back without a jobId. Poll instead.
     */
    const waitForGitOp = async (workspaceId: string, jobId: string, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const res = await request(`${base()}/api/workspaces/${workspaceId}/git/ops/${jobId}`);
            if (res.status === 200) {
                const job = res.json();
                if (job.status !== 'running') return job;
            }
            if (Date.now() >= deadline) {
                throw new Error(
                    `git op ${jobId} did not settle within ${timeoutMs}ms `
                    + `(last response ${res.status}: ${res.body})`,
                );
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    };

    const MOCK_LOCAL_RESULT = {
        branches: [
            { name: 'main', isCurrent: true, isRemote: false, lastCommitSubject: 'init', lastCommitDate: '2025-01-01' },
            { name: 'feature/x', isCurrent: false, isRemote: false, lastCommitSubject: 'add x', lastCommitDate: '2025-01-02' },
        ],
        totalCount: 2,
        hasMore: false,
    };

    const MOCK_REMOTE_RESULT = {
        branches: [
            { name: 'origin/main', isCurrent: false, isRemote: true, remoteName: 'origin', lastCommitSubject: 'init', lastCommitDate: '2025-01-01' },
        ],
        totalCount: 1,
        hasMore: false,
    };

    const MOCK_BRANCH_STATUS = {
        name: 'main',
        isDetached: false,
        ahead: 1,
        behind: 0,
        trackingBranch: 'origin/main',
        hasUncommittedChanges: true,
    };

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-branch-api-test-'));
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Test Repo', rootPath: WORKSPACE_ROOT },
            { id: 'ws-ops-test', name: 'Ops Test Repo', rootPath: '/test/ops-repo' },
            { id: 'ws-singular-test', name: 'Singular Test Repo', rootPath: '/test/singular-repo' },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store, mockBridge as any, tmpDir);
        registerGitRestRoutes(routes, { store: store, bridge: mockBridge as any, dataDir: tmpDir });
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
        mockGetLocalBranchesPaginated.mockReset();
        mockGetRemoteBranchesPaginated.mockReset();
        mockGetBranchStatus.mockReset();
        mockGetRepositoryStatus.mockReset();
        mockCreateBranch.mockReset();
        mockSwitchBranch.mockReset();
        mockDeleteBranch.mockReset();
        mockRenameBranch.mockReset();
        mockPush.mockReset();
        mockPull.mockReset();
        mockPullCurrentBranch.mockReset();
        mockFetch.mockReset();
        mockFetchCurrentBranch.mockReset();
        mockMergeBranch.mockReset();
        mockStashChanges.mockReset();
        mockPopStash.mockReset();
        mockGetRepoState.mockReset();
        mockRebaseContinue.mockReset();
        mockRebaseAbort.mockReset();
        mockMergeContinue.mockReset();
        mockMergeAbort.mockReset();
        mockRewordCommit.mockReset();
        mockBridgeEnqueue.mockReset();
        mockBridgeEnqueue.mockResolvedValue('task-mock-default');
        mockBridgeOn.mockReset();
        mockBridgeOff.mockReset();
        mockForgeExecGit.mockReset();
        mockForgeExecGit.mockReturnValue('');
    });

    // -----------------------------------------------------------------------
    // GET /api/workspaces/:id/git/branches
    // -----------------------------------------------------------------------

    describe('GET /api/workspaces/:id/git/branches', () => {
        it('should list local branches when type=local', async () => {
            mockGetLocalBranchesPaginated.mockReturnValue(MOCK_LOCAL_RESULT);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches?type=local`);
            const json = res.json();

            expect(res.status).toBe(200);
            expect(json.local).toEqual(isoDates(MOCK_LOCAL_RESULT));
            expect(json.remote).toBeUndefined();
        });

        it('should list remote branches when type=remote', async () => {
            mockGetRemoteBranchesPaginated.mockReturnValue(MOCK_REMOTE_RESULT);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches?type=remote`);
            const json = res.json();

            expect(res.status).toBe(200);
            expect(json.remote).toEqual(isoDates(MOCK_REMOTE_RESULT));
            expect(json.local).toBeUndefined();
        });

        it('should list all branches by default', async () => {
            mockGetLocalBranchesPaginated.mockReturnValue(MOCK_LOCAL_RESULT);
            mockGetRemoteBranchesPaginated.mockReturnValue(MOCK_REMOTE_RESULT);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches`);
            const json = res.json();

            expect(res.status).toBe(200);
            expect(json.local).toEqual(isoDates(MOCK_LOCAL_RESULT));
            expect(json.remote).toEqual(isoDates(MOCK_REMOTE_RESULT));
        });

        it('should forward pagination params to service', async () => {
            mockGetLocalBranchesPaginated.mockReturnValue(MOCK_LOCAL_RESULT);

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches?type=local&limit=25&offset=10`);

            expect(mockGetLocalBranchesPaginated).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                { limit: 25, offset: 10, searchPattern: undefined },
            );
        });

        it('should forward search param to service', async () => {
            mockGetLocalBranchesPaginated.mockReturnValue(MOCK_LOCAL_RESULT);

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches?type=local&search=feat`);

            expect(mockGetLocalBranchesPaginated).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                { limit: 100, offset: 0, searchPattern: 'feat' },
            );
        });

        it('should cap limit at 500', async () => {
            mockGetLocalBranchesPaginated.mockReturnValue(MOCK_LOCAL_RESULT);

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches?type=local&limit=9999`);

            expect(mockGetLocalBranchesPaginated).toHaveBeenCalledWith(
                WORKSPACE_ROOT,
                expect.objectContaining({ limit: 500 }),
            );
        });

        it('should return 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/nonexistent/git/branches`);

            expect(res.status).toBe(404);
            expect(res.json().error).toMatch(/not found/i);
        });

        it('should return 500 on git error', async () => {
            mockGetLocalBranchesPaginated.mockImplementation(() => { throw new Error('not a git repo'); });
            mockGetRemoteBranchesPaginated.mockImplementation(() => { throw new Error('not a git repo'); });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branches`);

            expect(res.status).toBe(500);
            expect(res.json().error).toBeDefined();
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run branchCreate
    // -----------------------------------------------------------------------

    describe('GitService.Run branchCreate', () => {
        it('should create a branch with valid name (no checkout)', async () => {
            mockCreateBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { branchCreate: { name: 'new-branch' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockCreateBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'new-branch', false);
        });

        it('should return 400 when name is missing', async () => {
            const res = await call(WORKSPACE_ID, { branchCreate: {} });

            expect(res.status).toBe(400);
        });

        it('should return 400 when name is empty string', async () => {
            const res = await call(WORKSPACE_ID, { branchCreate: { name: '' } });

            expect(res.status).toBe(400);
        });

        it('should pass checkout=true when specified', async () => {
            mockCreateBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { branchCreate: { name: 'feat', checkout: true } });

            expect(res.status).toBe(200);
            expect(mockCreateBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'feat', true);
        });

        it('should default checkout to false', async () => {
            mockCreateBranch.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { branchCreate: { name: 'feat' } });

            expect(mockCreateBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'feat', false);
        });

        it('should return git failure result on error', async () => {
            mockCreateBranch.mockResolvedValue({ success: false, error: 'branch already exists' });

            const res = await call(WORKSPACE_ID, { branchCreate: { name: 'existing' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'branch already exists' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run branchSwitch — switchBranch
    // -----------------------------------------------------------------------

    describe('GitService.Run branchSwitch', () => {
        beforeEach(() => {
            mockGetRepositoryStatus.mockResolvedValue({ dirty: false });
            mockGetRepoState.mockResolvedValue({ operation: 'none', conflictFiles: [] });
        });
        it('should switch to a branch', async () => {
            mockSwitchBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { branchSwitch: 'main' });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockSwitchBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'main', { force: false });
            expect(store.getAllProcesses).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: WORKSPACE_ID, status: ['queued', 'running', 'cancelling'] }));
        });

        it('should return 400 when name is missing', async () => {
            const res = await call(WORKSPACE_ID, { branchSwitch: '' });

            expect(res.status).toBe(400);
        });

        it('never forces a switch', async () => {
            mockSwitchBranch.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { branchSwitch: 'main' });

            expect(mockSwitchBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'main', { force: false });
        });

        it('refuses active Git jobs in the selected workspace', async () => {
            const getRunning = vi.spyOn(GitOpsStore.prototype, 'getRunning').mockResolvedValueOnce([{ status: 'running' }] as any);
            try {
                const res = await call(WORKSPACE_ID, { branchSwitch: 'main' });
                expect(res.code).toBe('failed_precondition');
                expect(getRunning).toHaveBeenCalledWith(WORKSPACE_ID);
                expect(mockSwitchBranch).not.toHaveBeenCalled();
            } finally {
                getRunning.mockRestore();
            }
        });

        it.each(['dirty', 'conflict', 'operation', 'unreadable', 'active'])('refuses %s workspace without switching', async reason => {
            if (reason === 'dirty') mockGetRepositoryStatus.mockResolvedValue({ dirty: true });
            if (reason === 'unreadable') mockGetRepositoryStatus.mockResolvedValue(null);
            if (reason === 'conflict') mockGetRepoState.mockResolvedValue({ operation: 'none', conflictFiles: ['a.ts'] });
            if (reason === 'operation') mockGetRepoState.mockResolvedValue({ operation: 'rebase', conflictFiles: [] });
            if (reason === 'active') vi.mocked(store.getAllProcesses).mockResolvedValueOnce([{ status: 'running' }] as any);
            const res = await call(WORKSPACE_ID, { branchSwitch: 'main' });
            expect(res.code).toBe('failed_precondition');
            expect(mockSwitchBranch).not.toHaveBeenCalled();
            expect(mockStashChanges).not.toHaveBeenCalled();
        });

        it('should return git failure result on error', async () => {
            mockSwitchBranch.mockResolvedValue({ success: false, error: 'checkout failed' });

            const res = await call(WORKSPACE_ID, { branchSwitch: 'nonexistent' });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'checkout failed' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run branchDelete — deleteBranch
    // -----------------------------------------------------------------------

    describe('GitService.Run branchDelete', () => {
        it('should delete a branch', async () => {
            mockDeleteBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { branchDelete: { name: 'old-branch' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockDeleteBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'old-branch', false);
        });

        it('should pass force=true from query param', async () => {
            mockDeleteBranch.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { branchDelete: { name: 'old-branch', force: true } });

            expect(mockDeleteBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'old-branch', true);
        });

        it('should use force=false when query param absent', async () => {
            mockDeleteBranch.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { branchDelete: { name: 'old-branch' } });

            expect(mockDeleteBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'old-branch', false);
        });

        it('should handle slash-containing branch names', async () => {
            mockDeleteBranch.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { branchDelete: { name: 'feature/foo' } });

            expect(mockDeleteBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'feature/foo', false);
        });

        it('should return 404 for unknown workspace', async () => {
            const res = await call('nonexistent', { branchDelete: { name: 'any' } });

            expect(res.status).toBe(404);
            expect(res.message).toMatch(/not found/i);
        });

        it('should return git failure result on error', async () => {
            mockDeleteBranch.mockResolvedValue({ success: false, error: 'branch not fully merged' });

            const res = await call(WORKSPACE_ID, { branchDelete: { name: 'unmerged' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'branch not fully merged' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run branchRename — renameBranch
    // -----------------------------------------------------------------------

    describe('GitService.Run branchRename', () => {
        it('should rename a branch', async () => {
            mockRenameBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { branchRename: { oldName: 'old', newName: 'new' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockRenameBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'old', 'new');
        });

        it('should return 400 when oldName is missing', async () => {
            const res = await call(WORKSPACE_ID, { branchRename: { newName: 'new' } });

            expect(res.status).toBe(400);
        });

        it('should return 400 when newName is missing', async () => {
            const res = await call(WORKSPACE_ID, { branchRename: { oldName: 'old' } });

            expect(res.status).toBe(400);
        });

        it('should return git failure result on error', async () => {
            mockRenameBranch.mockResolvedValue({ success: false, error: 'rename failed' });

            const res = await call(WORKSPACE_ID, { branchRename: { oldName: 'old', newName: 'new' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'rename failed' });
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/workspaces/:id/git/branch-status
    // -----------------------------------------------------------------------

    describe('GET /api/workspaces/:id/git/branch-status', () => {
        it('should return branch status', async () => {
            // One status read for the whole response: the dirty flag is derived
            // from it and handed to `getBranchStatus`, rather than costing a
            // second `git status` of its own.
            mockGetRepositoryStatus.mockResolvedValue({
                branch: 'main', isDetached: false, dirty: true, ahead: 1, behind: 0, unborn: false,
            });
            mockGetBranchStatus.mockReturnValue(MOCK_BRANCH_STATUS);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);
            const json = res.json();

            expect(res.status).toBe(200);
            expect(json).toEqual(MOCK_BRANCH_STATUS);
            expect(mockGetRepositoryStatus).toHaveBeenCalledWith(WORKSPACE_ROOT);
            expect(mockGetBranchStatus).toHaveBeenCalledWith(WORKSPACE_ROOT, true);
        });

        it('should return 404 for unknown workspace', async () => {
            const res = await request(`${base()}/api/workspaces/nonexistent/git/branch-status`);

            expect(res.status).toBe(404);
            expect(res.json().error).toMatch(/not found/i);
        });

        it('should return 500 on git error', async () => {
            mockGetRepositoryStatus.mockImplementation(() => { throw new Error('git failed'); });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);

            expect(res.status).toBe(500);
            expect(res.json().error).toBeDefined();
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run push — Push
    // -----------------------------------------------------------------------

    describe('GitService.Run push', () => {
        it('should push with default options (no body)', async () => {
            mockPush.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { push: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockPush).toHaveBeenCalledWith(WORKSPACE_ROOT, false);
        });

        it('should pass setUpstream=true when specified', async () => {
            mockPush.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { push: { setUpstream: true } });

            expect(mockPush).toHaveBeenCalledWith(WORKSPACE_ROOT, true);
        });

        it('should return failure result when push fails', async () => {
            mockPush.mockResolvedValue({ success: false, error: 'no remote' });

            const res = await call(WORKSPACE_ID, { push: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'no remote' });
        });

        it('should succeed with empty body (no Content-Type, no body)', async () => {
            mockPush.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { push: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockPush).toHaveBeenCalledWith(WORKSPACE_ROOT, false);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run push (up to a sha) — Push up to a specific commit
    // -----------------------------------------------------------------------

    describe('GitService.Run push (up to a sha)', () => {
        it('should push up to the specified commit hash', async () => {
            mockPushUpTo.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { push: { upToSha: 'abc123' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockPushUpTo).toHaveBeenCalledWith(WORKSPACE_ROOT, 'abc123');
        });

        it('pushes the whole branch when no sha is given', async () => {
            mockPushUpTo.mockClear();
            mockPush.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { push: { upToSha: '' } });

            expect(res.json()).toMatchObject({ success: true });
            expect(mockPushUpTo).not.toHaveBeenCalled();
            expect(mockPush).toHaveBeenCalledWith(WORKSPACE_ROOT, false);
        });

        it('rejects a sha that is not a string', async () => {
            mockPushUpTo.mockClear();
            const res = await call(WORKSPACE_ID, { push: { upToSha: 123 } });

            expect(res.status).toBe(400);
            expect(res.code).toBe('invalid_argument');
            expect(mockPushUpTo).not.toHaveBeenCalled();
        });

        it('should return failure result when pushUpTo fails', async () => {
            mockPushUpTo.mockResolvedValue({ success: false, error: 'no remote' });

            const res = await call(WORKSPACE_ID, { push: { upToSha: 'abc123' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'no remote' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run pull — Pull
    // -----------------------------------------------------------------------

    describe('GitService.Run pull', () => {
        it('should answer a jobId for async pull', async () => {
            mockPull.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { pull: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.jobId).toBeDefined();
            expect(typeof data.jobId).toBe('string');
            // Let the pull settle so the next test's pull isn't rejected as already running.
            await waitForGitOp(WORKSPACE_ID, data.jobId);
        });

        it('should pass rebase=true when specified', async () => {
            mockPull.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { pull: { rebase: true } });

            await waitForGitOp(WORKSPACE_ID, res.json().jobId);
            expect(mockPull).toHaveBeenCalledWith(WORKSPACE_ROOT, true);
        });

        it('should delegate current-branch-only pulls to the scoped service method', async () => {
            mockPullCurrentBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { pull: { rebase: true, currentBranchOnly: true } });

            await waitForGitOp(WORKSPACE_ID, res.json().jobId);
            expect(mockPullCurrentBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, true);
            expect(mockPull).not.toHaveBeenCalled();
        });

        it('should succeed with empty body (no Content-Type, no body)', async () => {
            mockPull.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { pull: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.jobId).toBeDefined();
            // Let the pull settle so the next test's pull isn't rejected as already running.
            await waitForGitOp(WORKSPACE_ID, data.jobId);
        });

        it('should answer Aborted when a pull is already running', async () => {
            // Use ws-ops-test for isolation (no leftover running jobs)
            mockPull.mockReturnValue(new Promise(() => {})); // never resolves

            const res1 = await call('ws-ops-test', { pull: {} });
            expect(res1.status).toBe(200);

            // Second pull on same workspace: should be rejected
            const res2 = await call('ws-ops-test', { pull: {} });
            expect(res2.status).toBe(409);
            expect(res2.code).toBe('aborted');
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/workspaces/:id/git/ops/latest — Latest git op
    // -----------------------------------------------------------------------

    describe('GET /api/workspaces/:id/git/ops/latest', () => {
        it('should return null when no ops exist for a workspace', async () => {
            // An op kind this workspace never ran
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/latest?op=fetch-never-run`);
            expect(res.status).toBe(200);
            expect(res.json()).toBeNull();
        });

        it('should return latest pull job after pull is triggered', async () => {
            mockPull.mockResolvedValue({ success: true });

            const pullRes = await call(WORKSPACE_ID, { pull: {} });
            const { jobId } = pullRes.json();

            await waitForGitOp(WORKSPACE_ID, jobId);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/latest?op=pull`);
            expect(res.status).toBe(200);
            const job = res.json();
            expect(job.id).toBe(jobId);
            expect(job.op).toBe('pull');
            expect(job.status).toBe('success');
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/workspaces/:id/git/ops/:jobId — Get job by ID
    // -----------------------------------------------------------------------

    describe('GET /api/workspaces/:id/git/ops/:jobId', () => {
        it('should return 404 for nonexistent job', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/nonexistent`);
            expect(res.status).toBe(404);
        });

        it('should return job details by ID', async () => {
            mockPull.mockResolvedValue({ success: true });

            const pullRes = await call(WORKSPACE_ID, { pull: {} });
            const { jobId } = pullRes.json();

            await waitForGitOp(WORKSPACE_ID, jobId);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/${jobId}`);
            expect(res.status).toBe(200);
            const job = res.json();
            expect(job.id).toBe(jobId);
            expect(job.status).toBe('success');
            expect(job.finishedAt).toBeDefined();
        });

        it('should show failed status when pull fails', async () => {
            mockPull.mockResolvedValue({ success: false, error: 'merge conflict' });

            const pullRes = await call(WORKSPACE_ID, { pull: {} });
            const { jobId } = pullRes.json();

            await waitForGitOp(WORKSPACE_ID, jobId);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/${jobId}`);
            expect(res.status).toBe(200);
            const job = res.json();
            expect(job.status).toBe('failed');
            expect(job.error).toBe('merge conflict');
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run fetch — Fetch
    // -----------------------------------------------------------------------

    describe('GitService.Run fetch', () => {
        it('should fetch all when no remote specified', async () => {
            mockFetch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { fetch: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockFetch).toHaveBeenCalledWith(WORKSPACE_ROOT, undefined);
        });

        it('should pass remote name when specified', async () => {
            mockFetch.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { fetch: { remote: 'upstream' } });

            expect(mockFetch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'upstream');
        });

        it('should delegate current-branch-only fetches to the scoped service method', async () => {
            mockFetchCurrentBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { fetch: { currentBranchOnly: true } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockFetchCurrentBranch).toHaveBeenCalledWith(WORKSPACE_ROOT);
            expect(mockFetch).not.toHaveBeenCalled();
        });

        it('should succeed with empty body (no Content-Type, no body)', async () => {
            mockFetch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { fetch: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockFetch).toHaveBeenCalledWith(WORKSPACE_ROOT, undefined);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run merge — Merge
    // -----------------------------------------------------------------------

    describe('GitService.Run merge', () => {
        it('should merge a valid branch', async () => {
            mockMergeBranch.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { merge: 'feature-x' });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockMergeBranch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'feature-x');
        });

        it('should return 400 when branch is missing', async () => {
            const res = await call(WORKSPACE_ID, { merge: '' });

            expect(res.status).toBe(400);
        });

        it('should return conflict result with HTTP 200', async () => {
            mockMergeBranch.mockResolvedValue({ success: false, error: 'CONFLICT' });

            const res = await call(WORKSPACE_ID, { merge: 'conflicting' });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'CONFLICT' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run stash — Stash
    // -----------------------------------------------------------------------

    describe('GitService.Run stash', () => {
        it('should stash with message', async () => {
            mockStashChanges.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { stash: { message: 'WIP: my message' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockStashChanges).toHaveBeenCalledWith(WORKSPACE_ROOT, 'WIP: my message');
        });

        it('should stash without message', async () => {
            mockStashChanges.mockResolvedValue({ success: true });

            await call(WORKSPACE_ID, { stash: {} });

            expect(mockStashChanges).toHaveBeenCalledWith(WORKSPACE_ROOT, undefined);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run stashPop — Pop stash
    // -----------------------------------------------------------------------

    describe('GitService.Run stashPop', () => {
        it('should pop stash successfully', async () => {
            mockPopStash.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { stashPop: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockPopStash).toHaveBeenCalledWith(WORKSPACE_ROOT);
        });

        it('should return failure when no stash entries', async () => {
            mockPopStash.mockResolvedValue({ success: false, error: 'No stash entries found.' });

            const res = await call(WORKSPACE_ID, { stashPop: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: false, message: 'No stash entries found.' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run reset — Hard reset
    // -----------------------------------------------------------------------

    describe('GitService.Run reset', () => {
        beforeEach(() => {
            mockForgeExecGit.mockReset();
            mockForgeExecGit.mockReturnValue('');
        });

        it('should hard-reset to a commit hash by default', async () => {
            const res = await call(WORKSPACE_ID, { reset: { sha: 'abc1234' } });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
            expect(mockForgeExecGit).toHaveBeenCalledWith(
                ['reset', '--hard', 'abc1234'],
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('should respect explicit mode=hard', async () => {
            await call(WORKSPACE_ID, { reset: { sha: 'abc1234', mode: 'RESET_MODE_HARD' } });

            expect(mockForgeExecGit).toHaveBeenCalledWith(
                ['reset', '--hard', 'abc1234'],
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('should support mode=soft', async () => {
            await call(WORKSPACE_ID, { reset: { sha: 'abc1234', mode: 'RESET_MODE_SOFT' } });

            expect(mockForgeExecGit).toHaveBeenCalledWith(
                ['reset', '--soft', 'abc1234'],
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('should support mode=mixed', async () => {
            await call(WORKSPACE_ID, { reset: { sha: 'abc1234', mode: 'RESET_MODE_MIXED' } });

            expect(mockForgeExecGit).toHaveBeenCalledWith(
                ['reset', '--mixed', 'abc1234'],
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('should default to hard when mode is an invalid value', async () => {
            await call(WORKSPACE_ID, { reset: { sha: 'abc1234', mode: 'RESET_MODE_REBASE' } });

            expect(mockForgeExecGit).toHaveBeenCalledWith(
                ['reset', '--hard', 'abc1234'],
                WORKSPACE_ROOT,
                expect.anything(),
            );
        });

        it('should return 400 when sha is missing', async () => {
            const res = await call(WORKSPACE_ID, { reset: {} });

            expect(res.status).toBe(400);
        });

        it('should return 404 for unknown workspace', async () => {
            const res = await call('nonexistent', { reset: { sha: 'abc1234' } });

            expect(res.status).toBe(404);
            expect(res.message).toMatch(/not found/i);
        });

        it('answers a failure when git reset fails', async () => {
            mockForgeExecGit.mockImplementation(() => { throw new Error('fatal: Could not reset HEAD'); });

            const res = await call(WORKSPACE_ID, { reset: { sha: 'badHash' } });

            expect(res.json().success).toBe(false);
            expect(res.json().message).toMatch(/fatal: Could not reset HEAD/);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run rebaseAutosquash — Rebase autosquash
    // -----------------------------------------------------------------------

    describe('GitService.Run rebaseAutosquash', () => {
        it('should answer a jobId for async rebase-autosquash', async () => {
            mockRebaseAutosquash.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { rebaseAutosquash: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.jobId).toBeDefined();
            expect(typeof data.jobId).toBe('string');
            // Let the job settle so the next test isn't rejected as already running.
            await waitForGitOp(WORKSPACE_ID, data.jobId);
        });

        it('should call rebaseAutosquash with the workspace root path', async () => {
            mockRebaseAutosquash.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { rebaseAutosquash: {} });

            await waitForGitOp(WORKSPACE_ID, res.json().jobId);
            expect(mockRebaseAutosquash).toHaveBeenCalledWith(WORKSPACE_ROOT);
        });

        it('should answer Aborted when a rebase-autosquash is already running', async () => {
            mockRebaseAutosquash.mockReturnValue(new Promise(() => {})); // never resolves

            const res1 = await call('ws-ops-test', { rebaseAutosquash: {} });
            expect(res1.status).toBe(200);

            // Second request on same workspace: should be rejected
            const res2 = await call('ws-ops-test', { rebaseAutosquash: {} });
            expect(res2.status).toBe(409);
            expect(res2.code).toBe('aborted');
        });

        it('should store failed status when rebase-autosquash fails', async () => {
            mockRebaseAutosquash.mockResolvedValue({ success: false, error: 'conflict during rebase' });

            const startRes = await call(WORKSPACE_ID, { rebaseAutosquash: {} });
            const { jobId } = startRes.json();

            await waitForGitOp(WORKSPACE_ID, jobId);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/${jobId}`);
            expect(res.status).toBe(200);
            const job = res.json();
            expect(job.status).toBe('failed');
            expect(job.error).toBe('conflict during rebase');
        });

        it('should return 404 for unknown workspace', async () => {
            const res = await call('ws-does-not-exist-xyz', { rebaseAutosquash: {} });
            expect(res.status).toBe(404);
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/workspaces/:id/git/repo-state — Repo state
    // -----------------------------------------------------------------------

    describe('GET /api/workspaces/:id/git/repo-state', () => {
        it('should return repo state from BranchService.getRepoState', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'rebase', conflictFiles: ['file1.ts'] });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/repo-state`);
            const json = res.json();

            expect(res.status).toBe(200);
            expect(json).toEqual({ operation: 'rebase', conflictFiles: ['file1.ts'] });
            expect(mockGetRepoState).toHaveBeenCalledWith(WORKSPACE_ROOT);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run continueOperation (rebase) — Rebase continue
    // -----------------------------------------------------------------------

    describe('GitService.Run continueOperation (rebase)', () => {
        it('continues the stopped rebase and answers a jobId', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'rebase', conflictFiles: [] });
            mockRebaseContinue.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { continueOperation: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.jobId).toBeDefined();
            expect(typeof data.jobId).toBe('string');
            await waitForGitOp(WORKSPACE_ID, data.jobId);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run abortOperation (rebase) — Rebase abort
    // -----------------------------------------------------------------------

    describe('GitService.Run abortOperation (rebase)', () => {
        it('aborts the stopped rebase', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'rebase', conflictFiles: [] });
            mockRebaseAbort.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { abortOperation: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
        });

        it('answers the abort failure', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'rebase', conflictFiles: [] });
            mockRebaseAbort.mockResolvedValue({ success: false, error: 'no rebase in progress' });

            const res = await call(WORKSPACE_ID, { abortOperation: {} });

            expect(res.json()).toMatchObject({ success: false, message: 'no rebase in progress' });
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run continueOperation (merge) — Merge continue
    // -----------------------------------------------------------------------

    describe('GitService.Run continueOperation (merge)', () => {
        it('continues the stopped merge and answers a jobId', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'merge', conflictFiles: [] });
            mockMergeContinue.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { continueOperation: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.jobId).toBeDefined();
            expect(typeof data.jobId).toBe('string');
            await waitForGitOp(WORKSPACE_ID, data.jobId);
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run abortOperation (merge) — Merge abort
    // -----------------------------------------------------------------------

    describe('GitService.Run abortOperation (merge)', () => {
        it('aborts the stopped merge', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'merge', conflictFiles: [] });
            mockMergeAbort.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { abortOperation: {} });

            expect(res.status).toBe(200);
            expect(res.json()).toMatchObject({ success: true });
        });

        it('answers the abort failure', async () => {
            mockGetRepoState.mockResolvedValue({ operation: 'merge', conflictFiles: [] });
            mockMergeAbort.mockResolvedValue({ success: false, error: 'no merge in progress' });

            const res = await call(WORKSPACE_ID, { abortOperation: {} });

            expect(res.json()).toMatchObject({ success: false, message: 'no merge in progress' });
        });
    });

    // -----------------------------------------------------------------------
    // POST /api/workspaces/:id/git/rebase-reorder — Rebase reorder
    // -----------------------------------------------------------------------

    describe('POST /api/workspaces/:id/git/rebase-reorder', () => {
        it('should enqueue an AI task and return 202 with taskId and jobId', async () => {
            mockBridgeEnqueue.mockResolvedValue('task-reorder-abc123');

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/rebase-reorder`, {
                method: 'POST',
                body: JSON.stringify({ commits: ['abc111', 'abc222'] }),
            });

            expect(res.status).toBe(202);
            const data = res.json();
            expect(data.taskId).toBe('task-reorder-abc123');
            expect(typeof data.jobId).toBe('string'); // backward-compat tracking ID
            expect(mockBridgeEnqueue).toHaveBeenCalledOnce();
            const enqueueArg = mockBridgeEnqueue.mock.calls[0][0];
            expect(enqueueArg.type).toBe('chat');
            expect(enqueueArg.displayName).toBe('Reorder 2 commits');
            expect(enqueueArg.payload.prompt).toContain('abc111');
            expect(enqueueArg.payload.prompt).toContain('abc222');
        });

        it('should return 400 when commits field is missing', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/rebase-reorder`, {
                method: 'POST',
                body: JSON.stringify({}),
            });

            expect(res.status).toBe(400);
        });

        it('should return 409 when a rebase-reorder is already running', async () => {
            const res1 = await request(`${base()}/api/workspaces/ws-ops-test/git/rebase-reorder`, {
                method: 'POST',
                body: JSON.stringify({ commits: ['abc111'] }),
            });
            expect(res1.status).toBe(202);

            // Second request hits the same workspace — gitOpsStore still shows running job
            const res2 = await request(`${base()}/api/workspaces/ws-ops-test/git/rebase-reorder`, {
                method: 'POST',
                body: JSON.stringify({ commits: ['abc222'] }),
            });
            expect(res2.status).toBe(409);
        });

        it('should use singular "commit" for displayName when one commit', async () => {
            const res = await request(`${base()}/api/workspaces/ws-singular-test/git/rebase-reorder`, {
                method: 'POST',
                body: JSON.stringify({ commits: ['abc111'] }),
            });

            expect(res.status).toBe(202);
            const enqueueArg = mockBridgeEnqueue.mock.calls[0][0];
            expect(enqueueArg.displayName).toBe('Reorder 1 commit');
        });
    });

    // -----------------------------------------------------------------------
    // GitService.Run reword — Reword commit title
    // -----------------------------------------------------------------------

    describe('GitService.Run reword', () => {
        it('should answer a jobId for valid hash and title', async () => {
            mockRewordCommit.mockResolvedValue({ success: true });

            const res = await call(WORKSPACE_ID, { reword: { sha: 'abc1234', title: 'New commit title' } });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.jobId).toBeDefined();
            expect(typeof data.jobId).toBe('string');
            await waitForGitOp(WORKSPACE_ID, data.jobId);
        });

        it('should return 400 when sha is missing', async () => {
            const res = await call(WORKSPACE_ID, { reword: { title: 'New title' } });

            expect(res.status).toBe(400);
        });

        it('should return 400 when title is missing', async () => {
            const res = await call(WORKSPACE_ID, { reword: { sha: 'abc1234' } });

            expect(res.status).toBe(400);
        });

        it('should return 400 when title is empty/whitespace', async () => {
            const res = await call(WORKSPACE_ID, { reword: { sha: 'abc1234', title: '   ' } });

            expect(res.status).toBe(400);
        });

        it('should answer Aborted when a reword operation is already running', async () => {
            mockRewordCommit.mockReturnValue(new Promise(() => {})); // never resolves

            const res1 = await call('ws-ops-test', { reword: { sha: 'abc1234', title: 'New title' } });
            expect(res1.status).toBe(200);

            const res2 = await call('ws-ops-test', { reword: { sha: 'abc5678', title: 'Another title' } });
            expect(res2.status).toBe(409);
            expect(res2.code).toBe('aborted');
        });
    });
});
