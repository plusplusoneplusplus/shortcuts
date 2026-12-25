/**
 * Tests for PUT /api/workspaces/:id/notes/content path resolution:
 * - Relative paths resolve against notesRoot (~/.coc/repos/<wsId>/notes/)
 * - Absolute paths inside wsDataDir or ~/.copilot are allowed
 * - Absolute paths outside allowed directories are rejected with 403
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { startFilesServer } from '../without-node';
import { rustFrontUnavailable } from '../targets';
import { safeRm } from '../../helpers/safe-rm';
import { isNotesFileUrl, notesRequest } from '../../helpers/notes-rpc-request';
import { isWorkspaceWireRequest, workspaceRequest } from '../../helpers/workspace-rpc-request';

// ============================================================================
// HTTP helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
    // The notes file routes are gone: run the old wire over FileService.
    if (isNotesFileUrl(url)) {return notesRequest(url, options).then(r => ({ headers: {}, rawBody: Buffer.from(r.body), ...r }));}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        // `agent: false` opens a fresh connection per request. Node 24's global
        // agent keeps sockets alive, and each test's port-0 server can land on
        // the port a previous test's server just closed — reusing that stale
        // pooled socket fails with ECONNRESET.
        const req = http.request(
            {
                agent: false,
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method ?? 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () =>
                    resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }),
                );
            },
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function postJSON(
    url: string,
    data: unknown,
): Promise<{ status: number; body: string }> {
    const body = JSON.stringify(data);
    return request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
        body,
    });
}

function putJSON(
    url: string,
    data: unknown,
): Promise<{ status: number; body: string }> {
    const body = JSON.stringify(data);
    return request(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
        body,
    });
}

// ============================================================================
// Tests
// ============================================================================

describe.skipIf(rustFrontUnavailable())('Notes Write Handler — PUT /notes/content security', { timeout: 30_000 }, () => {
    let server: Awaited<ReturnType<typeof startFilesServer>> | undefined;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-write-handler-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-write-ws-'));
        wsId = 'test-ws-' + Date.now();
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        await safeRm(dataDir);
        await safeRm(workspaceDir);
    });

    async function startServer(): ReturnType<typeof startFilesServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await startFilesServer(dataDir);
        return server;
    }

    async function registerWorkspace(srv: Awaited<ReturnType<typeof startFilesServer>>): Promise<void> {
        const res = await postJSON(`${srv.url}/api/workspaces`, {
            id: wsId,
            name: 'Test Workspace',
            rootPath: workspaceDir,
        });
        expect(res.status).toBe(201);
    }

    function wsDataDir(): string {
        return path.join(dataDir, 'repos', wsId);
    }

    function contentUrl(srv: Awaited<ReturnType<typeof startFilesServer>>): string {
        return `${srv.url}/api/workspaces/${wsId}/notes/content`;
    }

    // -------------------------------------------------------------------------
    // Happy path — notes directory (relative paths resolve against notesRoot)
    // -------------------------------------------------------------------------

    it('returns 200 when saving a nested note via relative path (regression: notes tree paths)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        // This mirrors how the note editor saves a note selected from the tree
        const res = await putJSON(contentUrl(srv), { path: 'Meeting/Rollout-Weekly-Sync.md', content: '# Sync' });
        expect(res.status).toBe(200);

        const abs = path.join(wsDataDir(), 'notes', 'Meeting', 'Rollout-Weekly-Sync.md');
        expect(fs.readFileSync(abs, 'utf-8')).toBe('# Sync');
    });

    it('returns 200 when saving a file inside the notes directory (absolute path)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        const abs = path.join(wsDataDir(), 'notes', 'page.md');
        const res = await putJSON(contentUrl(srv), { path: abs, content: '# Page' });
        expect(res.status).toBe(200);
        expect(fs.readFileSync(abs, 'utf-8')).toBe('# Page');
    });

    // -------------------------------------------------------------------------
    // Happy path — tasks directory (absolute paths)
    // -------------------------------------------------------------------------

    it('returns 200 when saving a .plan.md file inside the tasks directory (absolute path)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        // Pre-create the file (simulating what the AI wrote)
        const taskDir = path.join(wsDataDir(), 'tasks', 'coc', 'chat');
        fs.mkdirSync(taskDir, { recursive: true });
        const abs = path.join(taskDir, 'my-feature.plan.md');
        fs.writeFileSync(abs, '## Old', 'utf-8');

        const res = await putJSON(contentUrl(srv), { path: abs, content: '## Updated' });
        expect(res.status).toBe(200);
        const data = JSON.parse(res.body);
        expect(data.updated).toBe(true);
        expect(fs.readFileSync(abs, 'utf-8')).toBe('## Updated');
    });

    it('creates missing parent directories for a tasks path (absolute path)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        const abs = path.join(wsDataDir(), 'tasks', 'deep', 'new-file.md');
        const res = await putJSON(contentUrl(srv), { path: abs, content: '# New' });
        expect(res.status).toBe(200);
        expect(fs.existsSync(abs)).toBe(true);
        expect(fs.readFileSync(abs, 'utf-8')).toBe('# New');
    });

    // -------------------------------------------------------------------------
    // Happy path — ~/.copilot directory (session state files)
    // -------------------------------------------------------------------------

    it('returns 200 when saving a file inside ~/.copilot (absolute path)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        const copilotDir = path.join(os.homedir(), '.copilot', 'test-notes-write-handler-' + wsId);
        const testFile = path.join(copilotDir, 'plan.md');
        fs.mkdirSync(copilotDir, { recursive: true });
        try {
            const res = await putJSON(contentUrl(srv), { path: testFile, content: '# Plan' });
            expect(res.status).toBe(200);
            const data = JSON.parse(res.body);
            expect(data.updated).toBe(true);
            expect(fs.readFileSync(testFile, 'utf-8')).toBe('# Plan');
        } finally {
            fs.rmSync(copilotDir, { recursive: true, force: true });
        }
    });

    // -------------------------------------------------------------------------
    // Security — reject paths outside workspace data directory
    // -------------------------------------------------------------------------

    it('returns 403 for an absolute path outside the workspace data directory', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        const outsidePath = path.join(os.tmpdir(), 'evil.md');
        const res = await putJSON(contentUrl(srv), { path: outsidePath, content: 'evil' });
        expect(res.status).toBe(403);
        const data = JSON.parse(res.body);
        expect(data.error).toMatch(/outside workspace data directory/);
    });

    it('returns 403 when path traverses out of workspace data directory via ..', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        // Relative path with traversal
        const res = await putJSON(contentUrl(srv), { path: '../../etc/passwd', content: 'evil' });
        expect(res.status).toBe(403);
    });
});

// ============================================================================
// Mtime-based optimistic locking
// ============================================================================

describe.skipIf(rustFrontUnavailable())('Notes Write Handler — PUT /notes/content mtime optimistic locking', { timeout: 30_000 }, () => {
    let server: Awaited<ReturnType<typeof startFilesServer>> | undefined;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-write-mtime-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-write-mtime-ws-'));
        wsId = 'test-ws-' + Date.now();
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        await safeRm(dataDir);
        await safeRm(workspaceDir);
    });

    async function startServer(): ReturnType<typeof startFilesServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await startFilesServer(dataDir);
        return server;
    }

    async function registerWorkspace(srv: Awaited<ReturnType<typeof startFilesServer>>): Promise<void> {
        const res = await postJSON(`${srv.url}/api/workspaces`, {
            id: wsId,
            name: 'Test Workspace',
            rootPath: workspaceDir,
        });
        expect(res.status).toBe(201);
    }

    function contentUrl(srv: Awaited<ReturnType<typeof startFilesServer>>): string {
        return `${srv.url}/api/workspaces/${wsId}/notes/content`;
    }

    function getContentUrl(srv: Awaited<ReturnType<typeof startFilesServer>>, filePath: string): string {
        return `${srv.url}/api/workspaces/${wsId}/notes/content?path=${encodeURIComponent(filePath)}`;
    }

    // -------------------------------------------------------------------------
    // Stale mtime — 409 Conflict
    // -------------------------------------------------------------------------

    it('PUT with stale expectedMtime returns 409 with currentContent and currentMtime', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        // Write V1
        const res1 = await putJSON(contentUrl(srv), { path: 'conflict.md', content: '# V1' });
        expect(res1.status).toBe(200);
        const { mtime: mtime1 } = JSON.parse(res1.body);

        // External writer changes the file to V2
        const res2 = await putJSON(contentUrl(srv), { path: 'conflict.md', content: '# V2 (external)' });
        expect(res2.status).toBe(200);
        const notePath = path.join(dataDir, 'repos', wsId, 'notes', 'conflict.md');
        const future = new Date(Date.now() + 5_000);
        fs.utimesSync(notePath, future, future);

        // User tries to save with the old (stale) mtime
        const res3 = await putJSON(contentUrl(srv), {
            path: 'conflict.md', content: '# V2 (user)', expectedMtime: mtime1,
        });
        expect(res3.status).toBe(409);
        const data3 = JSON.parse(res3.body);
        expect(data3.error).toBe('conflict');
        expect(data3.reason).toBe('mtime_mismatch');
        expect(typeof data3.currentMtime).toBe('number');
        expect(data3.currentContent).toBe('# V2 (external)');
    });

    // -------------------------------------------------------------------------
    // New file with expectedMtime — no conflict
    // -------------------------------------------------------------------------

    it('PUT with expectedMtime for a non-existent file returns 200 (new file, no conflict)', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        const res = await putJSON(contentUrl(srv), {
            path: 'brand-new.md', content: '# New', expectedMtime: 99999,
        });
        expect(res.status).toBe(200);
        const data = JSON.parse(res.body);
        expect(data.updated).toBe(true);
        expect(typeof data.mtime).toBe('number');
    });

    // -------------------------------------------------------------------------
    // Mtime round-trip: GET → PUT → GET
    // -------------------------------------------------------------------------

    it('mtime flows correctly through GET → PUT → subsequent GET', async () => {
        const srv = await startServer();
        await registerWorkspace(srv);

        // Create
        await putJSON(contentUrl(srv), { path: 'flow.md', content: '# Step 1' });

        // GET to capture mtime
        const getRes = await request(getContentUrl(srv, 'flow.md'));
        const { mtime: getMtime } = JSON.parse(getRes.body);
        expect(typeof getMtime).toBe('number');

        // PUT with that mtime
        const putRes = await putJSON(contentUrl(srv), {
            path: 'flow.md', content: '# Step 2', expectedMtime: getMtime,
        });
        expect(putRes.status).toBe(200);
        const { mtime: putMtime } = JSON.parse(putRes.body);

        // Second GET — mtime should match the PUT response
        const getRes2 = await request(getContentUrl(srv, 'flow.md'));
        const { mtime: getMtime2, content } = JSON.parse(getRes2.body);
        expect(content).toBe('# Step 2');
        expect(Math.round(getMtime2)).toBe(Math.round(putMtime));
    });
});
