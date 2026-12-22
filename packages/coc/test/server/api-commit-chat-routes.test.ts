/**
 * HTTP-level tests for the 5 commit-chat API endpoints:
 *   - GET  /api/workspaces/:id/commit-chat-bindings          (list)
 *   - GET  /api/workspaces/:id/commit-chat-bindings/:hash     (get)
 *   - POST /api/workspaces/:id/commit-chat-bindings           (create)
 *   - DELETE /api/workspaces/:id/commit-chat-bindings/:hash   (delete)
 *   - POST /api/workspaces/:id/commit-chat-bindings/rebind    (rebind)
 *
 * Uses a real http.Server with registerApiRoutes + a temp dataDir.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';

// ============================================================================
// Mock child_process to prevent real git calls from co-registered git routes
// ============================================================================

vi.mock('child_process', function () { return ({
    execSync: vi.fn(() => ''),
    execFileSync: vi.fn(() => ''),
}); });

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        GitRangeService: vi.fn().mockImplementation(function () { return ({
            getCurrentBranch: vi.fn(),
            getCurrentBranch: vi.fn(),
            detectCommitRange: vi.fn(),
        }); }),
        BranchService: vi.fn().mockImplementation(function () { return ({
            getBranchStatus: vi.fn(),
            getBranchStatus: vi.fn(),
            hasUncommittedChanges: vi.fn(),
            hasUncommittedChanges: vi.fn(),
        }); }),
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

describe('Commit-Chat Binding API endpoints', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;
    let db: Database;

    const WORKSPACE_ID = 'ws-chat-test';

    beforeAll(async () => {
        db = new Database(':memory:');
        initializeDatabase(db);

        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Test Repo', rootPath: '/test/repo' },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store, undefined, undefined, undefined, db);
        registerGitRestRoutes(routes, { store, db });
        const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
    });

    const base = () => `http://127.0.0.1:${port}`;
    const api = (wsPath: string) => `${base()}/api/workspaces/${WORKSPACE_ID}/${wsPath}`;

    // ========================================================================
    // POST /api/workspaces/:id/commit-chat-bindings
    // ========================================================================

    describe('POST /commit-chat-bindings', () => {
        it('returns 400 for commitHash shorter than 4 characters', async () => {
            const res = await request(api('commit-chat-bindings'), {
                method: 'POST',
                body: JSON.stringify({ commitHash: 'abc', taskId: 'task-1' }),
            });
            expect(res.status).toBe(400);
        });
    });

    // ========================================================================
    // POST /api/workspaces/:id/commit-chat-bindings/rebind
    // ========================================================================

    describe('POST /commit-chat-bindings/rebind', () => {
        it('updates the bound process metadata and keeps the saved message', async () => {
            store.processes.set('proc-meta', {
                id: 'proc-meta',
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                metadata: {
                    type: 'chat',
                    workspaceId: WORKSPACE_ID,
                    commitChat: { commitHash: 'aaaa1111', commitMessage: 'Original subject' },
                },
            } as any);
            await request(api('commit-chat-bindings'), {
                method: 'POST',
                body: JSON.stringify({ commitHash: 'aaaa1111', taskId: 'proc-meta' }),
            });

            const res = await request(api('commit-chat-bindings/rebind'), {
                method: 'POST',
                body: JSON.stringify({ oldHash: 'aaaa1111', newHash: 'bbbb2222' }),
            });
            expect(res.status).toBe(200);
            expect(store.processes.get('proc-meta')!.metadata!.commitChat).toEqual({
                commitHash: 'bbbb2222',
                commitMessage: 'Original subject',
            });
        });

        it('resolves a queue_-prefixed process for a bare bound task ID', async () => {
            store.processes.set('queue_proc-q', {
                id: 'queue_proc-q',
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                metadata: { type: 'chat', workspaceId: WORKSPACE_ID, commitChat: { commitHash: 'cccc1111' } },
            } as any);
            await request(api('commit-chat-bindings'), {
                method: 'POST',
                body: JSON.stringify({ commitHash: 'cccc1111', taskId: 'proc-q' }),
            });

            const res = await request(api('commit-chat-bindings/rebind'), {
                method: 'POST',
                body: JSON.stringify({ oldHash: 'cccc1111', newHash: 'dddd2222' }),
            });
            expect(res.status).toBe(200);
            expect(store.processes.get('queue_proc-q')!.metadata!.commitChat).toEqual({ commitHash: 'dddd2222' });
        });

        it('rolls the binding back when the process metadata update fails', async () => {
            store.processes.set('proc-fail', {
                id: 'proc-fail',
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                metadata: { type: 'chat', workspaceId: WORKSPACE_ID, commitChat: { commitHash: 'eeee1111' } },
            } as any);
            await request(api('commit-chat-bindings'), {
                method: 'POST',
                body: JSON.stringify({ commitHash: 'eeee1111', taskId: 'proc-fail' }),
            });
            (store.updateProcess as any).mockRejectedValueOnce(new Error('store offline'));

            const res = await request(api('commit-chat-bindings/rebind'), {
                method: 'POST',
                body: JSON.stringify({ oldHash: 'eeee1111', newHash: 'ffff2222' }),
            });
            expect(res.status).toBeGreaterThanOrEqual(400);

            // The routing binding and the displayed commit must not disagree.
            expect((await request(api('commit-chat-bindings/eeee1111'))).status).toBe(200);
            expect((await request(api('commit-chat-bindings/ffff2222'))).status).toBe(404);
            expect(store.processes.get('proc-fail')!.metadata!.commitChat).toEqual({ commitHash: 'eeee1111' });
        });
    });

    // ========================================================================
    // POST /api/workspaces/:id/commit-chat-bindings/:hash/fresh
    // ========================================================================

    describe('POST /commit-chat-bindings/:hash/fresh', () => {
        it('clears the active binding but keeps the archived chat commit metadata', async () => {
            store.processes.set('proc-fresh', {
                id: 'proc-fresh',
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                metadata: {
                    type: 'chat',
                    workspaceId: WORKSPACE_ID,
                    commitChat: { commitHash: 'abba1234', commitMessage: 'Keep me' },
                },
            } as any);
            await request(api('commit-chat-bindings'), {
                method: 'POST',
                body: JSON.stringify({ commitHash: 'abba1234', taskId: 'proc-fresh' }),
            });

            const res = await request(api('commit-chat-bindings/abba1234/fresh'), { method: 'POST' });
            expect(res.status).toBe(200);

            // Binding is gone, but the archived conversation still names its commit.
            expect((await request(api('commit-chat-bindings/abba1234'))).status).toBe(404);
            expect(store.processes.get('proc-fresh')!.metadata!.commitChat).toEqual({
                commitHash: 'abba1234',
                commitMessage: 'Keep me',
            });
        });
    });

    // ========================================================================
    // Hash validation (route pattern matching)
    // ========================================================================

    describe('Hash validation', () => {
        it('rejects non-hex characters in GET /:hash (route mismatch)', async () => {
            const res = await request(api('commit-chat-bindings/ZZZZ'));
            // Route pattern /[a-f0-9]{4,40}/ won't match uppercase or non-hex
            expect(res.status).toBe(404);
        });

        it('rejects hash shorter than 4 chars in GET /:hash (route mismatch)', async () => {
            const res = await request(api('commit-chat-bindings/abc'));
            expect(res.status).toBe(404);
        });
    });
});
