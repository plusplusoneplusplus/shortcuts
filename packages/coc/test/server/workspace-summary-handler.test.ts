/**
 * Tests for GET /api/workspaces/:id/summary, which returns the workspace
 * task tree.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { resolveTaskRoot } from '../../src/server/tasks/task-root-resolver';
import { isTasksUrl, tasksRequest } from '../helpers/tasks-rpc-request';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';

// Mock loadDefaultMcpConfig from forge to control the global MCP config in tests.
const mockLoadDefaultMcpConfig = vi.fn().mockReturnValue({
    mcpServers: {} as Record<string, any>,
    configPath: '',
    loadedAt: 0,
});

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return {
        ...actual,
        loadDefaultMcpConfig: () => mockLoadDefaultMcpConfig(),
        executePipeline: vi.fn().mockResolvedValue({
            executionStats: { totalItems: 0, successfulItems: 0, failedItems: 0, durationMs: 0 },
            output: { formattedOutput: '' },
        }),
        sdkServiceRegistry: {
            getOrThrow: () => ({ sendMessage: vi.fn(), isAvailable: vi.fn().mockResolvedValue({ available: false }) }),
        },
    };
});
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        loadDefaultMcpConfig: () => mockLoadDefaultMcpConfig(),
        executePipeline: vi.fn().mockResolvedValue({
            executionStats: { totalItems: 0, successfulItems: 0, failedItems: 0, durationMs: 0 },
            output: { formattedOutput: '' },
        }),
        sdkServiceRegistry: {
            getOrThrow: () => ({ sendMessage: vi.fn(), isAvailable: vi.fn().mockResolvedValue({ available: false }) }),
        },
    };
});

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
        if (options.body) {
            req.write(options.body);
        }
        req.end();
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
// Tests
// ============================================================================

describe('Workspace Summary Handler', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let workspaceDir: string;
    let wsId: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-handler-test-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-workspace-'));
        wsId = 'test-ws-' + Date.now();
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(workspaceDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        return server;
    }

    async function registerWorkspace(srv: ExecutionServer, rootPath: string): Promise<string> {
        const res = await postJSON(`${srv.url}/api/workspaces`, {
            id: wsId,
            name: 'Test Workspace',
            rootPath,
        });
        expect(res.status).toBe(201);
        return wsId;
    }

    function createTaskFiles(files: Record<string, string>): void {
        const tasksDir = resolveTaskRoot({ dataDir, rootPath: workspaceDir, workspaceId: wsId }).absolutePath;
        for (const [filePath, content] of Object.entries(files)) {
            const fullPath = path.join(tasksDir, filePath);
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, content, 'utf-8');
        }
    }

    // ========================================================================
    // GET /api/workspaces/:id/summary
    // ========================================================================

    describe('GET /api/workspaces/:id/summary', () => {
        it('should return 404 for unknown workspace', async () => {
            const srv = await startServer();
            const res = await request(`${srv.url}/api/workspaces/nonexistent/summary`);
            expect(res.status).toBe(404);
            const body = JSON.parse(res.body);
            expect(body.error).toBe('Workspace not found');
        });

        it('should return the task tree when workspace has no data', async () => {
            const srv = await startServer();
            const id = await registerWorkspace(srv, workspaceDir);

            const res = await request(`${srv.url}/api/workspaces/${id}/summary`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);

            expect(body).not.toHaveProperty('workflows');
            expect(body.tasks).toBeDefined();
            expect(body.tasks.name).toBeDefined();
            expect(body.tasks.children).toBeDefined();
            expect(Array.isArray(body.tasks.children)).toBe(true);
        });

        it('should return tasks and ignore old workflow folders', async () => {
            const srv = await startServer();
            fs.mkdirSync(path.join(workspaceDir, '.vscode', 'workflows', 'old-pipe'), { recursive: true });

            createTaskFiles({
                'my-task.md': '# My Task\n\nSome content',
                'another-task.md': '# Another Task\n\nMore content',
            });

            const id = await registerWorkspace(srv, workspaceDir);
            const res = await request(`${srv.url}/api/workspaces/${id}/summary`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);

            expect(Object.keys(body)).toEqual(['tasks']);
            const allDocs = [...(body.tasks.singleDocuments || []), ...(body.tasks.documentGroups || [])];
            expect(allDocs.length).toBeGreaterThanOrEqual(2);
        });

        it('should include archive folder in tasks when showArchived=true', async () => {
            const srv = await startServer();

            createTaskFiles({
                'my-task.md': '# My Task',
                'archive/old-task.md': '# Old Task',
            });

            const id = await registerWorkspace(srv, workspaceDir);

            // Without showArchived — archive should not appear
            const defaultRes = await request(`${srv.url}/api/workspaces/${id}/summary`);
            expect(defaultRes.status).toBe(200);
            const defaultBody = JSON.parse(defaultRes.body);
            const defaultArchive = defaultBody.tasks.children?.find((c: any) => c.name === 'archive');
            expect(defaultArchive).toBeUndefined();

            // With showArchived=true — archive folder should appear
            const archiveRes = await request(`${srv.url}/api/workspaces/${id}/summary?showArchived=true`);
            expect(archiveRes.status).toBe(200);
            const archiveBody = JSON.parse(archiveRes.body);
            const archiveNode = archiveBody.tasks.children?.find((c: any) => c.name === 'archive');
            expect(archiveNode).toBeDefined();
            expect(archiveNode.isArchived).toBe(true);
        });

        it('should return task hierarchy with nested folders', async () => {
            const srv = await startServer();

            createTaskFiles({
                'feature1/task1.md': '# Task 1',
                'feature2/task2.md': '# Task 2',
            });

            const id = await registerWorkspace(srv, workspaceDir);
            const res = await request(`${srv.url}/api/workspaces/${id}/summary`);
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.tasks.children.length).toBe(2);
        });
    });

    // ========================================================================
    // Old endpoints are removed
    // ========================================================================

    describe('Old endpoints removed', () => {
        it('GET /api/workspaces/:id/workflows should return 404', async () => {
            const srv = await startServer();
            const id = await registerWorkspace(srv, workspaceDir);

            const res = await request(`${srv.url}/api/workspaces/${id}/workflows`);
            expect(res.status).toBe(404);
        });

        it('GET /api/workspaces/:id/tasks should return 404', async () => {
            const srv = await startServer();
            const id = await registerWorkspace(srv, workspaceDir);

            const res = await request(`${srv.url}/api/workspaces/${id}/tasks`);
            expect(res.status).toBe(404);
        });
    });
});
