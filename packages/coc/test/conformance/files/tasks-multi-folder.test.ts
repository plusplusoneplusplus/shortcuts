/**
 * Tests for multi-folder tasks support:
 * - resolveAllTaskRoots()
 * - GET /tasks with folderPaths
 * - PATCH /tasks/settings
 * - GET /tasks/settings includes folderPaths
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startFilesServer } from '../without-node';
import { rustFrontUnavailable } from '../targets';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { resolveTaskRoot } from '@plusplusoneplusplus/coc-native';
import { readTasksSettings, writeTasksSettings } from '../../helpers/tasks-settings';
import { isTasksUrl, tasksRequest } from '../../helpers/tasks-rpc-request';
import { isWorkspaceWireRequest, workspaceRequest } from '../../helpers/workspace-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
    // The task routes are gone: run the old wire over FileService + SettingService.
    if (isTasksUrl(url)) {return tasksRequest(url, options).then(r => ({ headers: {}, ...r }));}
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
                    resolve({
                        status: res.statusCode || 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function patchJSON(url: string, data: unknown) {
    return request(url, {
        method: 'PATCH',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

function postJSON(url: string, data: unknown) {
    return request(url, {
        method: 'POST',
        body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json' },
    });
}

// ============================================================================
// Integration tests: HTTP routes
// ============================================================================

describe.skipIf(rustFrontUnavailable())('Tasks Multi-Folder HTTP API', () => {
    let server: Awaited<ReturnType<typeof startFilesServer>> | undefined;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-folder-test-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-folder-ws-'));
        wsId = 'test-mf-' + Date.now();
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(workspaceDir, { recursive: true, force: true });
    });

    async function startServer(): ReturnType<typeof startFilesServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await startFilesServer(dataDir);
        return server;
    }

    async function registerWorkspace(srv: Awaited<ReturnType<typeof startFilesServer>>, rootPath: string): Promise<string> {
        const res = await postJSON(`${srv.url}/api/workspaces`, {
            id: wsId,
            name: 'Test Workspace',
            rootPath,
        });
        expect(res.status).toBe(201);
        return wsId;
    }

    function createTaskFilesInDir(dir: string, files: Record<string, string>): void {
        for (const [filePath, content] of Object.entries(files)) {
            const fullPath = path.join(dir, filePath);
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, content, 'utf-8');
        }
    }

    // ------------------------------------------------------------------
    // GET /tasks/settings includes folderPaths
    // ------------------------------------------------------------------

    it('GET /tasks/settings injects .vscode/tasks when dir exists and no settings file', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        fs.mkdirSync(path.join(workspaceDir, '.vscode', 'tasks'), { recursive: true });

        const res = await request(`${srv.url}/api/workspaces/${wsId}/tasks/settings`);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.folderPaths).toEqual(['.vscode/tasks']);
        expect(body.hasDefaultFolderPaths).toBe(true);
    });

    // ------------------------------------------------------------------
    // PATCH /tasks/settings
    // ------------------------------------------------------------------

    it('PATCH /tasks/settings saves and returns folderPaths', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // The additional path is inside the workspace
        const extraDir = path.join(workspaceDir, 'extra-tasks');
        fs.mkdirSync(extraDir, { recursive: true });

        const res = await patchJSON(`${srv.url}/api/workspaces/${wsId}/tasks/settings`, {
            folderPaths: [extraDir],
        });
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.folderPaths).toEqual([extraDir]);

        // Verify persistence
        const settings = readTasksSettings(dataDir, wsId);
        expect(settings.folderPaths).toEqual([extraDir]);
    });

    it('PATCH /tasks/settings rejects paths outside trusted dirs', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        const res = await patchJSON(`${srv.url}/api/workspaces/${wsId}/tasks/settings`, {
            folderPaths: ['/some/untrusted/random/path'],
        });
        expect(res.status).toBe(403);
    });

    // ------------------------------------------------------------------
    // GET /tasks with multi-folder
    // ------------------------------------------------------------------

    it('GET /summary returns virtual root tasks when multiple folders configured', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Create primary tasks
        const primaryDir = resolveTaskRoot({ dataDir, rootPath: workspaceDir, workspaceId: wsId }).absolutePath;
        createTaskFilesInDir(primaryDir, {
            'primary-task.md': '# Primary Task',
        });

        // Create additional tasks folder inside workspace
        const extraDir = path.join(workspaceDir, 'extra-tasks');
        createTaskFilesInDir(extraDir, {
            'extra-task.md': '# Extra Task',
        });

        // Configure multi-folder
        writeTasksSettings(dataDir, wsId, { folderPaths: [extraDir] });

        const res = await request(`${srv.url}/api/workspaces/${wsId}/summary`);
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);

        // Should be a virtual root with 2 children
        expect(body.tasks.name).toBe('Tasks');
        expect(body.tasks.children).toHaveLength(2);

        // Each child should have task documents
        const primaryChild = body.tasks.children[0];
        const extraChild = body.tasks.children[1];
        expect(primaryChild.singleDocuments.length + primaryChild.documentGroups.length).toBeGreaterThanOrEqual(1);
        expect(extraChild.singleDocuments.length + extraChild.documentGroups.length).toBeGreaterThanOrEqual(1);
    });

    // ------------------------------------------------------------------
    // PATCH /tasks/content with multi-folder
    // ------------------------------------------------------------------

    it('PATCH /tasks/content writes to a file in an additional folder via folderPath', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Create additional tasks folder with a file
        const extraDir = path.join(workspaceDir, 'extra-tasks');
        createTaskFilesInDir(extraDir, {
            'plan.md': '# Original',
        });

        // Configure multi-folder
        writeTasksSettings(dataDir, wsId, { folderPaths: [extraDir] });

        const res = await patchJSON(`${srv.url}/api/workspaces/${wsId}/tasks/content`, {
            path: 'plan.md',
            content: '# Updated via folderPath',
            folderPath: extraDir,
        });
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.updated).toBe(true);

        // Verify file was actually written
        const written = fs.readFileSync(path.join(extraDir, 'plan.md'), 'utf-8');
        expect(written).toBe('# Updated via folderPath');
    });

    it('PATCH /tasks/content rejects folderPath that is not a configured task root', async () => {
        const srv = await startServer();
        await registerWorkspace(srv, workspaceDir);

        // Create a directory with a file but don't configure it as a task root
        const unconfigured = path.join(workspaceDir, 'unconfigured');
        createTaskFilesInDir(unconfigured, {
            'plan.md': '# Content',
        });

        const res = await patchJSON(`${srv.url}/api/workspaces/${wsId}/tasks/content`, {
            path: 'plan.md',
            content: '# Hacked',
            folderPath: unconfigured,
        });
        // Should fall through to primary root check, then additional roots, then workspace fallback
        // Since the file doesn't exist in any of those, it should fail
        expect(res.status).not.toBe(200);
    });

});
