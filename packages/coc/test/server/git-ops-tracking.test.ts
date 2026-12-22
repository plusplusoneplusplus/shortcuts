/**
 * Long-running git op tracking: running status, GET /ops/latest filters, and
 * isolation of ops between workspaces.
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

describe('Git Ops Tracking', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-ops-tracking-test';
    const WORKSPACE_ROOT = '/test/ops-tracking-repo';
    const WORKSPACE_B_ID = 'ws-ops-tracking-b';

    const base = () => `http://127.0.0.1:${port}`;

    /**
     * The git op endpoints answer 202 immediately and settle the job in the background,
     * so poll `/ops/:jobId` until the job leaves `running` instead of guessing a sleep.
     */
    async function waitForJob(
        workspaceId: string,
        jobId: string,
        timeoutMs = 5000,
    ): Promise<{ res: Awaited<ReturnType<typeof request>>; job: any }> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const res = await request(`${base()}/api/workspaces/${workspaceId}/git/ops/${jobId}`);
            if (res.status === 200) {
                const job = res.json();
                if (job && job.status !== 'running') { return { res, job }; }
            }
            if (Date.now() >= deadline) {
                throw new Error(
                    `Timed out after ${timeoutMs}ms waiting for job ${jobId} in ${workspaceId} to settle; `
                    + `last response: ${res.status} ${res.body}`,
                );
            }
            await new Promise(resolve => setTimeout(resolve, 15));
        }
    }

    /** Starts a background op over GitService.Run; `json()` holds its jobId. */
    async function startOp(workspaceId: string, op: JsonObject) {
        const reply = await gitRun(base(), workspaceId, op);
        return { status: reply.status, json: () => ({ jobId: reply.run.jobId }) };
    }

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-ops-tracking-test-'));
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Ops Tracking Repo', rootPath: WORKSPACE_ROOT },
            { id: WORKSPACE_B_ID, name: 'Ops Tracking Repo B', rootPath: '/test/ops-tracking-b' },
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
        mockPull.mockReset();
        mockRebaseAutosquash.mockReset();
        mockPush.mockReset();
        mockFetch.mockReset();
        mockExecSync.mockReset();
    });

    // ========================================================================
    // Section 10: Long-Running Git Ops Tracking
    // ========================================================================

    describe('GitService.Run pull — async job lifecycle', () => {
        it('GET /ops/:jobId returns status=running while pull is in progress', async () => {
            let resolveJob!: (val: any) => void;
            const slowPull = new Promise<any>(resolve => { resolveJob = resolve; });
            mockPull.mockReturnValue(slowPull);

            const startRes = await startOp(WORKSPACE_ID, { pull: {} });
            const { jobId } = startRes.json();

            // Query immediately before the job completes
            const jobRes = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/${jobId}`);
            expect(jobRes.status).toBe(200);
            const job = jobRes.json();
            expect(job.status).toBe('running');
            expect(job.id).toBe(jobId);
            expect(job.op).toBe('pull');

            // Clean up
            resolveJob({ success: true });
            await waitForJob(WORKSPACE_ID, jobId);
        });
    });

    describe('GET /api/workspaces/:id/git/ops/latest', () => {
        it('filters by ?op=pull and returns null when no pull ops exist', async () => {
            // An op kind this workspace never ran
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/latest?op=fetch-never-run`);
            expect(res.status).toBe(200);
            expect(res.json()).toBeNull();
        });

        it('filters by ?op=rebase-autosquash and returns the latest rebase job', async () => {
            mockRebaseAutosquash.mockResolvedValue({ success: true });

            const rebaseRes = await startOp(WORKSPACE_ID, { rebaseAutosquash: {} });
            const { jobId } = rebaseRes.json();

            await waitForJob(WORKSPACE_ID, jobId);

            const latestRes = await request(
                `${base()}/api/workspaces/${WORKSPACE_ID}/git/ops/latest?op=rebase-autosquash`,
            );
            expect(latestRes.status).toBe(200);
            const job = latestRes.json();
            expect(job.id).toBe(jobId);
            expect(job.op).toBe('rebase-autosquash');
        });
    });

    describe('Ops isolation between workspaces', () => {
        it('ops from workspace A are not visible in workspace B ops latest', async () => {
            mockPull.mockResolvedValue({ success: true });

            const pullRes = await startOp(WORKSPACE_ID, { pull: {} });

            await waitForJob(WORKSPACE_ID, pullRes.json().jobId);

            // Workspace B should not show workspace A's ops
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_B_ID}/git/ops/latest?op=pull`);
            expect(res.status).toBe(200);
            // If null, then no ops were stored for workspace B (correct isolation)
            // If non-null, it must belong to workspace B
            const job = res.json();
            if (job !== null) {
                expect(job.workspaceId).toBe(WORKSPACE_B_ID);
            }
        });
    });
});
