/**
 * Detached HEAD state: GET /branch-status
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
import { withGitRpc } from './helpers/git-rpc';

// ============================================================================
// Mock BranchService
// ============================================================================

const mockGetBranchStatus = vi.fn();
const mockHasUncommittedChanges = vi.fn();
/** The single status read the branch-status route is supposed to make. */
const mockGetRepositoryStatus = vi.fn();
const mockGetLocalBranchesPaginated = vi.fn();
const mockGetRemoteBranchesPaginated = vi.fn();
const mockCreateBranch = vi.fn();
const mockSwitchBranch = vi.fn();
const mockGetRepoState = vi.fn();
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

const mockForgeExecGit = vi.fn();
const mockLoadGitHistory = vi.fn();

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
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            getCurrentBranch: vi.fn().mockReturnValue('main'),
            getCurrentBranch: vi.fn().mockResolvedValue('main'),
            detectCommitRange: vi.fn(),
        }); }),
        execGitAsync: (...args: any[]) => Promise.resolve(mockForgeExecGit(...args)),
        loadGitHistory: (...args: any[]) => mockLoadGitHistory(...args),
        BranchService: vi.fn().mockImplementation(function () { return ({
            getBranchStatus: vi.fn(async (...args: any[]) => mockGetBranchStatus(...args)),
            hasUncommittedChanges: vi.fn(async (...args: any[]) => mockHasUncommittedChanges(...args)),
            // The branch-status route reads one status and derives the dirty
            // flag from it, so `dirty` has to track whatever a case set on
            // `mockHasUncommittedChanges` or every dirty assertion goes vacuous.
            getRepositoryStatus: vi.fn(async (...args: any[]) => mockGetRepositoryStatus(...args)),
            getLocalBranchesPaginated: mockGetLocalBranchesPaginated,
            getRemoteBranchesPaginated: mockGetRemoteBranchesPaginated,
            createBranch: mockCreateBranch,
            switchBranch: mockSwitchBranch,
            getRepoState: mockGetRepoState,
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

describe('Git Branch Edge Cases', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-branch-edge-test';
    const WORKSPACE_ROOT = '/test/branch-edge-repo';

    const base = () => `http://127.0.0.1:${port}`;

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-branch-edge-test-'));
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Branch Edge Repo', rootPath: WORKSPACE_ROOT },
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
        mockGetRepositoryStatus.mockReset();
        mockCreateBranch.mockReset();
        mockSwitchBranch.mockReset();
        mockDeleteBranch.mockReset();
        mockRenameBranch.mockReset();
        mockPush.mockReset();
        mockPull.mockReset();
        mockFetch.mockReset();
        mockMergeBranch.mockReset();
        mockStashChanges.mockReset();
        mockPopStash.mockReset();
        mockExecSync.mockReset();
        mockForgeExecGit.mockReset();
        mockForgeExecGit.mockReturnValue('');
        mockLoadGitHistory.mockReset();
        mockLoadGitHistory.mockResolvedValue([]);
        // Sensible defaults
        mockHasUncommittedChanges.mockReturnValue(false);
        mockGetRepositoryStatus.mockResolvedValue({
            branch: 'main', isDetached: false, dirty: false, ahead: 0, behind: 0, unborn: false,
        });
        mockGetBranchStatus.mockReturnValue({
            name: 'main',
            isDetached: false,
            ahead: 0,
            behind: 0,
            hasUncommittedChanges: false,
        });
    });

    // ========================================================================
    // Section 4: Detached HEAD State
    // ========================================================================

    describe('GET /api/workspaces/:id/git/branch-status — detached HEAD', () => {
        it('returns isDetached=true and detachedHash when HEAD is detached', async () => {
            mockHasUncommittedChanges.mockReturnValue(false);
            mockGetBranchStatus.mockReturnValue({
                name: null,
                isDetached: true,
                detachedHash: 'abc1234def567890',
                ahead: 0,
                behind: 0,
                hasUncommittedChanges: false,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);

            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.isDetached).toBe(true);
            expect(data.detachedHash).toBe('abc1234def567890');
            expect(data.name).toBeNull();
        });

        it('reads the working tree once and feeds the dirty flag to the branch read', async () => {
            // Regression guard for the de-duplication: the route used to run
            // `hasUncommittedChanges` and then `getBranchStatus`, which is two
            // `git status` spawns for one screen. `getRepositoryStatus` already
            // answers the first question, and `getBranchStatus` takes the flag
            // as a parameter for exactly this reason.
            mockGetRepositoryStatus.mockResolvedValue({
                branch: 'main', isDetached: false, dirty: true, ahead: 0, behind: 0, unborn: false,
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);

            expect(res.status).toBe(200);
            expect(mockGetRepositoryStatus).toHaveBeenCalledTimes(1);
            expect(mockHasUncommittedChanges).not.toHaveBeenCalled();
            expect(mockGetBranchStatus).toHaveBeenCalledWith(expect.any(String), true);
        });

        it('reports a clean tree when the status read fails outright', async () => {
            // `getRepositoryStatus` answers null for a path git cannot read, and
            // `hasUncommittedChanges` answered false there. Same flag either way.
            mockGetRepositoryStatus.mockResolvedValue(null);

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/branch-status`);

            expect(res.status).toBe(200);
            expect(mockGetBranchStatus).toHaveBeenCalledWith(expect.any(String), false);
        });
    });
});
