/**
 * POST /api/workspaces/:id/git/commit-message/generate and GitService.Run commit.
 * WorkingTreeService and the one-shot AI call are mocked.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import { gitRun, withGitRpc } from './helpers/git-rpc';
import type { JsonObject } from '@bufbuild/protobuf';

const mockGetCommitContext = vi.fn();
const mockCommitChanges = vi.fn();
const mockInvokeOneShotAI = vi.fn();
const mockBroadcastGitChanged = vi.fn();

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return {
        ...actual,
        WorkingTreeService: vi.fn().mockImplementation(function () { return ({
            getCommitContext: mockGetCommitContext,
            commitChanges: mockCommitChanges,
        }); }),
    };
});

vi.mock('../../src/server/core/one-shot-ai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/server/core/one-shot-ai')>();
    return { ...actual, invokeOneShotAI: (...args: any[]) => mockInvokeOneShotAI(...args) };
});

function post(url: string, body: unknown): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request({
            hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf-8');
                resolve({ status: res.statusCode || 0, json: text ? JSON.parse(text) : undefined });
            });
        });
        req.on('error', reject);
        req.end(JSON.stringify(body));
    });
}

describe('git commit routes', () => {
    let server: http.Server;
    let port: number;
    const WS = 'ws-commit';
    const ROOT = '/test/commit-repo';
    const OTHER = 'ws-commit-other';
    const OTHER_ROOT = '/test/other-repo';
    const base = () => `http://127.0.0.1:${port}/api/workspaces`;

    beforeAll(async () => {
        const store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WS, name: 'Commit Repo', rootPath: ROOT },
            { id: OTHER, name: 'Other Repo', rootPath: OTHER_ROOT },
        ]);
        const routes: Route[] = [];
        registerApiRoutes(routes, store, undefined, undefined, () => ({ broadcastGitChanged: mockBroadcastGitChanged }) as any);
        registerGitRestRoutes(routes, { store: store, getWsServer: () => ({ broadcastGitChanged: mockBroadcastGitChanged }) as any });
        server = http.createServer(withGitRpc(createRouter({ routes, spaHtml: '<html></html>' }), {
            store, getWsServer: () => ({ broadcastGitChanged: mockBroadcastGitChanged }),
        }));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        mockGetCommitContext.mockReset();
        mockCommitChanges.mockReset();
        mockInvokeOneShotAI.mockReset();
        mockBroadcastGitChanged.mockReset();
    });

    const context = (mode: 'staged' | 'all', root = ROOT) => ({
        mode,
        files: [
            { filePath: `${root}/src/a.ts`, status: 'modified', stage: mode === 'staged' ? 'staged' : 'unstaged' },
            { filePath: `${root}/src/b.ts`, status: 'untracked', stage: 'untracked' },
        ],
        diff: 'diff --git a/src/a.ts b/src/a.ts\n+export const a = 1;\n',
    });

    describe('POST /git/commit-message/generate', () => {
        it('returns the AI message with the commit mode and file count', async () => {
            mockGetCommitContext.mockResolvedValue(context('all'));
            mockInvokeOneShotAI.mockResolvedValue({ success: true, response: '```\nfeat(core): add a\n\n\n\nAdd the a export.\n```' });

            const res = await post(`${base()}/${WS}/git/commit-message/generate`, {});

            expect(res.status).toBe(200);
            expect(res.json).toEqual({ message: 'feat(core): add a\n\nAdd the a export.', mode: 'all', fileCount: 2 });
            expect(mockGetCommitContext).toHaveBeenCalledWith(ROOT);
            const [prompt] = mockInvokeOneShotAI.mock.calls[0];
            expect(prompt).toContain('Conventional Commits');
            expect(prompt).toContain('src/a.ts');
            expect(prompt).toContain('export const a = 1;');
        });

        it('reads the addressed workspace (multi-repo) and passes an explicit model', async () => {
            mockGetCommitContext.mockResolvedValue(context('staged', OTHER_ROOT));
            mockInvokeOneShotAI.mockResolvedValue({ success: true, response: 'fix: x' });

            const res = await post(`${base()}/${OTHER}/git/commit-message/generate`, { model: 'm-1' });

            expect(res.status).toBe(200);
            expect(res.json.mode).toBe('staged');
            expect(mockGetCommitContext).toHaveBeenCalledWith(OTHER_ROOT);
            expect(mockInvokeOneShotAI.mock.calls[0][1]).toMatchObject({ model: 'm-1' });
        });

        it('reports an AI failure as an internal error with its message', async () => {
            mockGetCommitContext.mockResolvedValue(context('all'));
            mockInvokeOneShotAI.mockResolvedValue({ success: false, error: 'model exploded', unavailable: false });

            const res = await post(`${base()}/${WS}/git/commit-message/generate`, {});

            expect(res.status).toBe(500);
            expect(res.json).toEqual({ error: 'model exploded' });
        });

        it('maps an unavailable AI service to 503', async () => {
            mockGetCommitContext.mockResolvedValue(context('all'));
            mockInvokeOneShotAI.mockResolvedValue({ success: false, error: 'AI service unavailable', unavailable: true });

            const res = await post(`${base()}/${WS}/git/commit-message/generate`, {});
            expect(res.status).toBe(503);
        });

        it('refuses with 400 when there is nothing to commit, without calling the AI', async () => {
            mockGetCommitContext.mockResolvedValue({ mode: 'all', files: [], diff: '' });

            const res = await post(`${base()}/${WS}/git/commit-message/generate`, {});

            expect(res.status).toBe(400);
            expect(res.json.error).toMatch(/Nothing to commit/);
            expect(mockInvokeOneShotAI).not.toHaveBeenCalled();
        });
    });

    describe('GitService.Run commit', () => {
        const rpcBase = () => `http://127.0.0.1:${port}`;

        it('commits the trimmed message, answers the sha and broadcasts git-changed', async () => {
            mockCommitChanges.mockResolvedValue({ success: true, hash: 'abc123', mode: 'staged', fileCount: 1 });

            const res = await gitRun(rpcBase(), WS, { commit: { message: '  feat: x\n\nbody \n' } });

            expect(res.status).toBe(200);
            expect(res.run).toMatchObject({ success: true, sha: 'abc123', commitMode: 'staged', fileCount: 1 });
            expect(mockCommitChanges).toHaveBeenCalledWith(ROOT, 'feat: x\n\nbody');
            expect(mockBroadcastGitChanged).toHaveBeenCalledWith(WS, 'commit');
        });

        it('answers git failures with the error and does not broadcast', async () => {
            mockCommitChanges.mockResolvedValue({ success: false, error: 'pre-commit hook failed' });

            const res = await gitRun(rpcBase(), WS, { commit: { message: 'feat: x' } });

            expect(res.run.success).toBe(false);
            expect(res.run.message).toMatch(/pre-commit hook failed/);
            expect(mockBroadcastGitChanged).not.toHaveBeenCalled();
        });

        it.each([[{}], [{ message: '   ' }], [{ message: 42 }]])('rejects a missing or blank message (%j)', async (body) => {
            const res = await gitRun(rpcBase(), WS, { commit: body as JsonObject });
            expect(res.status).toBe(400);
            expect(mockCommitChanges).not.toHaveBeenCalled();
        });
    });
});
