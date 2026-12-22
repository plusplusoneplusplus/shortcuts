/**
 * Stash, stash-pop and fetch failures through GitService.Run.
 *
 * Mocks BranchService.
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
const mockGetLocalBranchesPaginated = vi.fn();
const mockGetRemoteBranchesPaginated = vi.fn();
const mockCreateBranch = vi.fn();
const mockSwitchBranch = vi.fn();
const mockDeleteBranch = vi.fn();
const mockRenameBranch = vi.fn();
const mockPush = vi.fn();
const mockPull = vi.fn();
const mockFetch = vi.fn();
const mockMergeBranch = vi.fn();
const mockStashChanges = vi.fn();
const mockPopStash = vi.fn();
const mockRebaseAutosquash = vi.fn();
const mockCherryPick = vi.fn();

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            getCurrentBranch: vi.fn().mockReturnValue('main'),
            getCurrentBranch: vi.fn().mockResolvedValue('main'),
            detectCommitRange: vi.fn(),
        }); }),
        BranchService: vi.fn().mockImplementation(function () { return ({
            getBranchStatus: vi.fn(async (...args: any[]) => mockGetBranchStatus(...args)),
            hasUncommittedChanges: vi.fn(async (...args: any[]) => mockHasUncommittedChanges(...args)),
            getLocalBranchesPaginated: mockGetLocalBranchesPaginated,
            getRemoteBranchesPaginated: mockGetRemoteBranchesPaginated,
            createBranch: mockCreateBranch,
            switchBranch: mockSwitchBranch,
            deleteBranch: mockDeleteBranch,
            renameBranch: mockRenameBranch,
            push: mockPush,
            pull: mockPull,
            fetch: mockFetch,
            mergeBranch: mockMergeBranch,
            stashChanges: mockStashChanges,
            popStash: mockPopStash,
            rebaseAutosquash: mockRebaseAutosquash,
            cherryPick: mockCherryPick,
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
// Test Suite
// ============================================================================

describe('Git Stash, Push, and Pull Edge Cases', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-stash-push-test';
    const WORKSPACE_ROOT = '/test/stash-push-repo';

    const base = () => `http://127.0.0.1:${port}`;
    /** One GitService.Run call; `json()` is its answer. */
    const call = async (workspaceId: string, op: JsonObject) => {
        const reply = await gitRun(base(), workspaceId, op);
        return { ...reply, json: () => reply.run as any };
    };

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-stash-push-test-'));
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Stash Push Repo', rootPath: WORKSPACE_ROOT },
            // Additional workspace for concurrent-operation isolation
            { id: 'ws-pull-isolated', name: 'Pull Isolated Repo', rootPath: '/test/pull-isolated' },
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
        mockPush.mockReset();
        mockPull.mockReset();
        mockFetch.mockReset();
        mockStashChanges.mockReset();
        mockPopStash.mockReset();
        mockExecSync.mockReset();
        // Sensible defaults
        mockHasUncommittedChanges.mockReturnValue(false);
        mockGetBranchStatus.mockReturnValue({
            name: 'main',
            isDetached: false,
            ahead: 0,
            behind: 0,
            hasUncommittedChanges: false,
        });
    });

    // ========================================================================
    // Section 5: Stash Operations
    // ========================================================================

    describe('GitService.Run stash — edge cases', () => {
        it('returns "nothing to stash" message when no changes exist', async () => {
            mockStashChanges.mockResolvedValue({
                success: false,
                error: 'No local changes to save',
            });

            const res = await call(WORKSPACE_ID, { stash: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.success).toBe(false);
            expect(data.message).toContain('No local changes');
        });
    });

    describe('GitService.Run stashPop — edge cases', () => {
        it('returns conflict result when stash pop produces conflicts', async () => {
            mockPopStash.mockResolvedValue({
                success: false,
                error: 'STASH_CONFLICT',
                conflicts: ['src/index.ts'],
            });

            const res = await call(WORKSPACE_ID, { stashPop: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.success).toBe(false);
            expect(data.message).toContain('STASH_CONFLICT');
        });

        it('answers NotFound for an unknown repo', async () => {
            const res = await call('ws-does-not-exist', { stashPop: {} });

            expect(res.status).toBe(404);
        });
    });

    // ========================================================================
    // Section 6: Push and Pull Errors
    // ========================================================================

    describe('GitService.Run fetch — error scenarios', () => {
        it('returns error when remote is unreachable', async () => {
            mockFetch.mockResolvedValue({
                success: false,
                error: 'Could not resolve host: unreachable.example.com',
            });

            const res = await call(WORKSPACE_ID, { fetch: {} });

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.success).toBe(false);
            expect(data.message).toContain('Could not resolve host');
        });
    });
});
