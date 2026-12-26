/**
 * Workspace CRUD Lifecycle Tests — Section 6
 *
 * Tests for the full lifecycle of workspace CRUD:
 * - POST /api/workspaces → create
 * - GET /api/workspaces → list
 * - GET /api/workspaces/:id → get by id
 * - PATCH /api/workspaces/:id → update
 * - DELETE /api/workspaces/:id → remove
 *
 * Also covers path/name edge cases (spaces, Unicode, Windows-style paths).
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';
import { isWorkspaceWireRequest, workspaceRequest } from '../../helpers/workspace-rpc-request';

// ============================================================================
// HTTP Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf-8') });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function jsonReq(url: string, method: string, data?: unknown) {
    const body = data !== undefined ? JSON.stringify(data) : undefined;
    return request(url, { method, body, headers: { 'Content-Type': 'application/json' } });
}

// ============================================================================
// Tests
// ============================================================================

describe.skipIf(rustFrontUnavailable())('Workspace CRUD Lifecycle', { timeout: 30_000 }, () => {
    let server: Awaited<ReturnType<typeof startFilesServer>> | undefined;
    let dataDir: string;
    let wsDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-crud-test-'));
        wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-crud-dir-'));
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(wsDir, { recursive: true, force: true });
    });

    async function startServer(): ReturnType<typeof startFilesServer> {
        server = await startFilesServer(dataDir);
        return server;
    }

    // ========================================================================
    // Create
    // ========================================================================

    describe('POST /api/workspaces — Create', () => {
        it('POST with same ID twice → second call upserts (200-family, no crash)', async () => {
            const srv = await startServer();
            await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-same-id',
                name: 'First',
                rootPath: wsDir,
            });
            const res = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-same-id',
                name: 'Updated name',
                rootPath: wsDir,
            });
            // Registration is idempotent — no error, returns 201
            expect(res.status).toBe(201);
        });
    });

    describe('Registering, changing and deleting', () => {
        it('should register a workspace and list it', async () => {
            const srv = await startServer();

            const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-1',
                name: 'frontend',
                rootPath: '/home/user/frontend',
                color: '#ff0000',
            });
            expect(createRes.status).toBe(201);
            const created = JSON.parse(createRes.body);
            expect(created.id).toBe('ws-1');
            expect(created.name).toBe('frontend');
            expect(created.color).toBe('#ff0000');

            const listRes = await request(`${srv.url}/api/workspaces`);
            expect(listRes.status).toBe(200);
            const listed = JSON.parse(listRes.body);
            const nonVirtual = listed.workspaces.filter((ws: any) => !ws.virtual);
            expect(nonVirtual).toHaveLength(1);
            expect(nonVirtual[0].id).toBe('ws-1');
            // isGitRepo should be present (false for non-existent path)
            expect(typeof nonVirtual[0].isGitRepo).toBe('boolean');
        });

        it('should return isGitRepo=true for a real git repo and false for a non-git directory', async () => {
            const srv = await startServer();

            // Create a temp directory with .git to simulate a git repo
            const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-'));
            fs.mkdirSync(path.join(gitDir, '.git'));

            // Create a temp directory without .git
            const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-nongit-'));

            try {
                await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                    id: 'ws-git', name: 'git-repo', rootPath: gitDir,
                });
                await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                    id: 'ws-nongit', name: 'non-git', rootPath: nonGitDir,
                });

                const listRes = await request(`${srv.url}/api/workspaces`);
                const listed = JSON.parse(listRes.body);
                const gitWs = listed.workspaces.find((ws: any) => ws.id === 'ws-git');
                const nonGitWs = listed.workspaces.find((ws: any) => ws.id === 'ws-nongit');

                expect(gitWs.isGitRepo).toBe(true);
                expect(nonGitWs.isGitRepo).toBe(false);
            } finally {
                fs.rmSync(gitDir, { recursive: true, force: true });
                fs.rmSync(nonGitDir, { recursive: true, force: true });
            }
        });

        it('should return 400 when required fields are missing', async () => {
            const srv = await startServer();

            const res = await jsonReq(`${srv.url}/api/workspaces`, 'POST', { id: 'ws-1' });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).error).toContain('Missing required fields');
        });

        it('should return 400 on invalid JSON', async () => {
            const srv = await startServer();

            const res = await request(`${srv.url}/api/workspaces`, {
                method: 'POST',
                body: 'not json',
                headers: { 'Content-Type': 'application/json' },
            });
            expect(res.status).toBe(400);
        });

        it('should delete a workspace', async () => {
            const srv = await startServer();
            await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-del', name: 'to-delete', rootPath: '/tmp/del',
            });

            const delRes = await request(`${srv.url}/api/workspaces/ws-del`, { method: 'DELETE' });
            expect(delRes.status).toBe(204);

            const listRes = await request(`${srv.url}/api/workspaces`);
            const listed = JSON.parse(listRes.body);
            expect(listed.workspaces.find((w: any) => w.id === 'ws-del')).toBeUndefined();
        });

        it('should return 404 when deleting non-existent workspace', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/workspaces/no-such-ws`, { method: 'DELETE' });
            expect(res.status).toBe(404);
        });

        it('should patch workspace fields', async () => {
            const srv = await startServer();
            await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-patch', name: 'old-name', rootPath: '/tmp/patch', color: '#000',
            });

            const patchRes = await jsonReq(`${srv.url}/api/workspaces/ws-patch`, 'PATCH', {
                name: 'new-name', color: '#fff',
            });
            expect(patchRes.status).toBe(200);
            const body = JSON.parse(patchRes.body);
            expect(body.workspace.name).toBe('new-name');
            expect(body.workspace.color).toBe('#fff');
            expect(body.workspace.rootPath).toBe(path.resolve('/tmp/patch'));
        });

        it('should return 404 when patching non-existent workspace', async () => {
            const srv = await startServer();
            const res = await jsonReq(`${srv.url}/api/workspaces/nope`, 'PATCH', { name: 'x' });
            expect(res.status).toBe(404);
        });

        it('should auto-detect remoteUrl during workspace registration for git repos', async () => {
            const srv = await startServer();
            const repoPath = path.resolve(__dirname, '../../../../..');
            const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-remote', name: 'remote-test', rootPath: repoPath,
            });
            expect(createRes.status).toBe(201);
            const body = JSON.parse(createRes.body);
            // The project root is a git repo with a remote
            expect(body.remoteUrl).toBeDefined();
            expect(typeof body.remoteUrl).toBe('string');
            expect(body.remoteUrl!.length).toBeGreaterThan(0);
        });

        it('should use provided remoteUrl over auto-detected one', async () => {
            const srv = await startServer();
            const repoPath = path.resolve(__dirname, '../../../../..');
            const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-explicit-remote', name: 'explicit-remote', rootPath: repoPath,
                remoteUrl: 'https://github.com/custom/repo.git',
            });
            expect(createRes.status).toBe(201);
            const body = JSON.parse(createRes.body);
            expect(body.remoteUrl).toBe('https://github.com/custom/repo.git');
        });

        it('should not set remoteUrl for non-git directories', async () => {
            const srv = await startServer();
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-git-'));
            await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-no-remote', name: 'no-remote', rootPath: tmpDir,
            });
            const listRes = await request(`${srv.url}/api/workspaces`);
            const workspaces = JSON.parse(listRes.body).workspaces;
            const ws = workspaces.find((w: any) => w.id === 'ws-no-remote');
            expect(ws.remoteUrl).toBeUndefined();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should allow updating remoteUrl via PATCH', async () => {
            const srv = await startServer();
            await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-patch-remote', name: 'patch-remote', rootPath: '/tmp/patch-remote',
            });
            const patchRes = await jsonReq(`${srv.url}/api/workspaces/ws-patch-remote`, 'PATCH', {
                remoteUrl: 'https://github.com/patched/repo.git',
            });
            expect(patchRes.status).toBe(200);
            const body = JSON.parse(patchRes.body);
            expect(body.workspace.remoteUrl).toBe('https://github.com/patched/repo.git');
        });
    });

    // ========================================================================
    // Path/name edge cases
    // ========================================================================

    describe('Edge cases', () => {
        it('Workspace with path containing spaces → CRUD succeeds', async () => {
            const spaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws path with spaces-'));
            try {
                const srv = await startServer();
                const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                    id: 'ws-spaces-1',
                    name: 'Space Path',
                    rootPath: spaceDir,
                });
                expect(createRes.status).toBe(201);

                const listRes = await request(`${srv.url}/api/workspaces`);
                const listBody = JSON.parse(listRes.body);
                const ws = (listBody.workspaces ?? []).find((w: any) => w.id === 'ws-spaces-1');
                expect(ws).toBeDefined();
                expect(ws.rootPath).toBe(spaceDir);
            } finally {
                fs.rmSync(spaceDir, { recursive: true, force: true });
            }
        });

        it('Workspace with Unicode name → stored and retrieved correctly', async () => {
            const srv = await startServer();
            const unicodeName = 'プロジェクト ABC 🚀';
            const createRes = await jsonReq(`${srv.url}/api/workspaces`, 'POST', {
                id: 'ws-unicode-1',
                name: unicodeName,
                rootPath: wsDir,
            });
            expect(createRes.status).toBe(201);

            const listRes = await request(`${srv.url}/api/workspaces`);
            const listBody = JSON.parse(listRes.body);
            const ws = (listBody.workspaces ?? []).find((w: any) => w.id === 'ws-unicode-1');
            expect(ws).toBeDefined();
            expect(ws.name).toBe(unicodeName);
        });
    });
});
