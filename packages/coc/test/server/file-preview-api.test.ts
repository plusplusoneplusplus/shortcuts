/**
 * Tests for GET /api/workspaces/:id/files/preview endpoint
 * that returns file content for hover tooltips and full-content dialogs.
 */

import { isRepoGroupWireRequest, repoGroupRequest } from '../helpers/repo-group-rpc-request';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { isWorkspaceWireRequest, workspaceRequest } from '../helpers/workspace-rpc-request';
import { filePreviewRequest, isFilePreviewUrl, rawDownloadUrl } from '../helpers/file-preview-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
    if (isRepoGroupWireRequest(url, options.method)) {return repoGroupRequest(url, options) as never;}
    // The preview routes are gone: run the old wire over FileService.
    if (isFilePreviewUrl(url)) {return filePreviewRequest(url).then(r => ({ headers: {}, ...r }));}
    // Downloads are GET /api/raw.
    url = rawDownloadUrl(url) ?? url;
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

describe('File Preview API', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let workspaceDir: string;
    let externalDirs: string[];

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-preview-test-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-preview-ws-'));
        externalDirs = [];
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(workspaceDir, { recursive: true, force: true });
        for (const dir of externalDirs) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        return server;
    }

    async function registerWorkspace(srv: ExecutionServer, rootPath: string, id = 'test-ws-' + Date.now()): Promise<string> {
        const res = await postJSON(`${srv.url}/api/workspaces`, {
            id,
            name: 'Test Workspace',
            rootPath,
        });
        expect(res.status).toBe(201);
        return id;
    }

    async function createRepoGroup(srv: ExecutionServer, members: string[]): Promise<string> {
        const res = await postJSON(`${srv.url}/api/repo-groups`, {
            name: 'Preview Group',
            members,
        });
        expect(res.status).toBe(201);
        return JSON.parse(res.body).workspace.id;
    }

    function createExternalDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.homedir(), prefix));
        externalDirs.push(dir);
        return dir;
    }

    function createFile(relativePath: string, content: string): string {
        const fullPath = path.join(workspaceDir, relativePath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf-8');
        return fullPath;
    }

    // ========================================================================
    // Happy Path
    // ========================================================================

    describe('GET /api/workspaces/:id/files/preview — Happy Path', () => {
        it('returns first 20 lines by default', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const lines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`);
            const fullPath = createFile('src/main.ts', lines.join('\n'));

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.fileName).toBe('main.ts');
            expect(body.lines).toHaveLength(20);
            expect(body.lines[0]).toBe('Line 1');
            expect(body.lines[19]).toBe('Line 20');
            expect(body.totalLines).toBe(50);
            expect(body.truncated).toBe(true);
            expect(body.language).toBe('ts');
            expect(body.path).toBe(fullPath);
        });

        it('returns all lines when lines=0', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const lines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`);
            const fullPath = createFile('readme.md', lines.join('\n'));

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}&lines=0`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.lines).toHaveLength(30);
            expect(body.truncated).toBe(false);
        });

        it('returns custom number of lines', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const lines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`);
            const fullPath = createFile('data.txt', lines.join('\n'));

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}&lines=5`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.lines).toHaveLength(5);
            expect(body.truncated).toBe(true);
        });

        it('handles small files without truncation', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fullPath = createFile('small.txt', 'Hello\nWorld');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.lines).toHaveLength(2);
            expect(body.truncated).toBe(false);
            expect(body.totalLines).toBe(2);
        });

        it('returns correct language from extension', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fullPath = createFile('styles.css', 'body { color: red; }');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.language).toBe('css');
        });
    });

    // ========================================================================
    // Size limit (Files tab opens with lines=0)
    // ========================================================================

    describe('GET /api/workspaces/:id/files/preview — Size limit', () => {
        const MB = 1024 * 1024;

        const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf-8').digest('hex');

        /** ASCII text of exactly `bytes` bytes, with marker lines at both ends. */
        function textOfBytes(bytes: number): string {
            const head = 'BEGIN\n';
            const tail = '\nEND\n';
            return head + 'x'.repeat(bytes - head.length - tail.length) + tail;
        }

        async function previewFull(srv: ExecutionServer, wsId: string, fullPath: string) {
            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}&lines=0`
            );
            return { status: res.status, body: JSON.parse(res.body) };
        }

        it.each([
            ['just above the old 4 MB cap', 4 * MB + 1],
            ['exactly at the 16 MB cap', 16 * MB],
        ])('returns the full text of a file %s', async (_label, bytes) => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);
            const text = textOfBytes(bytes);
            const fullPath = createFile(`preview-${bytes}.json`, text);

            const { status, body } = await previewFull(srv, wsId, fullPath);

            expect(status).toBe(200);
            expect(body).toMatchObject({
                type: 'file',
                path: fullPath,
                fileName: `preview-${bytes}.json`,
                language: 'json',
                totalLines: 3,
                truncated: false,
            });
            expect(body.lines[0]).toBe('BEGIN');
            expect(body.lines[2]).toBe('END');
            // Compare digests so a mismatch does not diff multi-MB strings.
            expect(Buffer.byteLength(body.content, 'utf-8')).toBe(bytes);
            expect(sha256(body.content)).toBe(sha256(text));
        });

        it('rejects a file one byte over 16 MB, counting bytes rather than characters', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);
            // 8 MiB + 1 characters, but 16 MiB + 1 bytes in UTF-8.
            const text = 'a' + 'é'.repeat(8 * MB);
            expect(text.length).toBeLessThan(16 * MB);
            expect(Buffer.byteLength(text, 'utf-8')).toBe(16 * MB + 1);
            const fullPath = createFile('over-16mb.json', text);

            const { status, body } = await previewFull(srv, wsId, fullPath);

            expect(status).toBe(400);
            expect(body).toEqual({ error: 'File too large (max 16MB)' });
        });
    });

    // ========================================================================
    // Error Cases
    // ========================================================================

    describe('GET /api/workspaces/:id/files/preview — Error Cases', () => {
        it('returns 404 for unknown workspace', async () => {
            const srv = await startServer();
            const res = await request(
                `${srv.url}/api/workspaces/nonexistent/files/preview?path=/some/file`
            );
            expect(res.status).toBe(404);
            const body = JSON.parse(res.body);
            expect(body.error).toBe('Workspace not found');
        });

        it('returns 400 when path is missing', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview`
            );
            expect(res.status).toBe(400);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('Missing required query parameter');
        });

        it('returns 403 for path traversal outside workspace', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=/etc/passwd`
            );
            expect(res.status).toBe(403);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('outside workspace');
        });

        it('returns 404 for non-existent file', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fakePath = path.join(workspaceDir, 'does-not-exist.ts');
            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fakePath)}`
            );
            expect(res.status).toBe(404);
            const body = JSON.parse(res.body);
            expect(body.error).toBe('File not found');
        });

        it('returns image preview for image file extensions', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fullPath = createFile('image.png', 'fake binary content');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.type).toBe('image');
            expect(body.mimeType).toBe('image/png');
        });

        it('returns directory listing for directories', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const dirPath = path.join(workspaceDir, 'subdir');
            fs.mkdirSync(dirPath, { recursive: true });
            fs.writeFileSync(path.join(dirPath, 'file-a.ts'), '');
            fs.mkdirSync(path.join(dirPath, 'nested'), { recursive: true });

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(dirPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.type).toBe('directory');
            expect(body.dirName).toBe('subdir');
            expect(body.entries).toHaveLength(2);
            // Directories first, then files
            expect(body.entries[0]).toEqual({ name: 'nested', isDirectory: true });
            expect(body.entries[1]).toEqual({ name: 'file-a.ts', isDirectory: false });
            expect(body.totalEntries).toBe(2);
            expect(body.truncated).toBe(false);
        });
    });

    // ========================================================================
    // Relative paths (regression: path must resolve against workspace root,
    // not the server process cwd)
    // ========================================================================

    describe('GET /api/workspaces/:id/files/preview — Relative paths', () => {
        it('resolves a workspace-relative path against the workspace root', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const lines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`);
            createFile('src/server/main.ts', lines.join('\n'));

            const relPath = path.join('src', 'server', 'main.ts');
            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(relPath)}&lines=0`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.fileName).toBe('main.ts');
            expect(body.lines).toHaveLength(30);
            // Server echoes the absolute resolved path
            expect(body.path).toBe(path.join(workspaceDir, 'src', 'server', 'main.ts'));
        });

        it('returns 403 for a relative path that escapes the workspace', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const relTraversal = path.join('..', '..', '..', '..', 'etc', 'passwd');
            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(relTraversal)}`
            );
            expect(res.status).toBe(403);
            const body = JSON.parse(res.body);
            expect(body.error).toContain('outside workspace');
        });
    });

    // ========================================================================
    // Repo-group member paths
    // ========================================================================

    describe('GET /api/workspaces/:id/files/preview — Repo-group members', () => {
        it.each(['&lines=0', '&resolve=true', '&download=true'])(
            'resolves a sibling-member reference to its actual owner (%s)', async query => {
                const srv = await startServer();
                const containerDir = createExternalDir('.file-preview-siblings-');
                const sourceDir = path.join(containerDir, 'source');
                const targetDir = path.join(containerDir, '3FS');
                fs.mkdirSync(sourceDir);
                fs.mkdirSync(targetDir);
                const unrelatedDir = createExternalDir('.file-preview-unrelated-');
                const unrelatedId = await registerWorkspace(srv, unrelatedDir, 'preview-unrelated');
                const sourceId = await registerWorkspace(srv, sourceDir, 'preview-source');
                const targetId = await registerWorkspace(srv, targetDir, 'preview-target');
                const groupId = await createRepoGroup(srv, [unrelatedId, sourceId, targetId]);
                const targetFile = path.join(targetDir, 'src', 'fuse', 'IovTable.cc');
                fs.mkdirSync(path.dirname(targetFile), { recursive: true });
                fs.writeFileSync(targetFile, 'member content\n', 'utf-8');

                const res = await request(
                    `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent('../3FS/src/fuse/IovTable.cc')}${query}`
                );

                expect(res.status).toBe(200);
                if (query === '&download=true') {
                    expect(res.body).toBe('member content\n');
                    expect(res.headers['content-disposition']).toContain('IovTable.cc');
                } else {
                    expect(JSON.parse(res.body)).toMatchObject({
                        type: 'file', path: targetFile, resolvedWorkspaceId: targetId,
                        ...(query === '&lines=0' ? { content: 'member content\n' } : {}),
                    });
                }
            },
        );

        it('allows an absolute path inside a live member workspace', async () => {
            const srv = await startServer();
            const memberDir = createExternalDir('.file-preview-live-member-');
            const memberId = await registerWorkspace(srv, memberDir, 'preview-live-member');
            const groupId = await createRepoGroup(srv, [memberId]);
            const memberFile = path.join(memberDir, 'src', 'member.ts');
            fs.mkdirSync(path.dirname(memberFile), { recursive: true });
            fs.writeFileSync(memberFile, 'export const member = true;\n', 'utf-8');

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(memberFile)}&lines=0`
            );

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.path).toBe(memberFile);
            expect(body.resolvedWorkspaceId).toBe(memberId);
            expect(body.content).toBe('export const member = true;\n');
        });

        it('probes live members in order for a relative path and resolves the second match', async () => {
            const srv = await startServer();
            const firstDir = createExternalDir('.file-preview-first-member-');
            const secondDir = createExternalDir('.file-preview-second-member-');
            const firstId = await registerWorkspace(srv, firstDir, 'preview-first-member');
            const secondId = await registerWorkspace(srv, secondDir, 'preview-second-member');
            const groupId = await createRepoGroup(srv, [firstId, secondId]);
            const relativePath = path.join('src', 'shared.ts');
            const secondFile = path.join(secondDir, relativePath);
            fs.mkdirSync(path.dirname(secondFile), { recursive: true });
            fs.writeFileSync(secondFile, 'export const owner = "second";\n', 'utf-8');

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(relativePath)}&lines=0`
            );

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.path).toBe(secondFile);
            expect(body.resolvedWorkspaceId).toBe(secondId);
            expect(body.content).toBe('export const owner = "second";\n');
        });

        it('uses the first live member when a relative path exists in multiple members', async () => {
            const srv = await startServer();
            const firstDir = createExternalDir('.file-preview-first-match-');
            const secondDir = createExternalDir('.file-preview-second-match-');
            const firstId = await registerWorkspace(srv, firstDir, 'preview-first-match');
            const secondId = await registerWorkspace(srv, secondDir, 'preview-second-match');
            const groupId = await createRepoGroup(srv, [firstId, secondId]);
            const relativePath = path.join('src', 'shared.ts');
            for (const [root, owner] of [[firstDir, 'first'], [secondDir, 'second']] as const) {
                const memberFile = path.join(root, relativePath);
                fs.mkdirSync(path.dirname(memberFile), { recursive: true });
                fs.writeFileSync(memberFile, `export const owner = "${owner}";\n`, 'utf-8');
            }

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(relativePath)}&lines=0`
            );

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.path).toBe(path.join(firstDir, relativePath));
            expect(body.resolvedWorkspaceId).toBe(firstId);
            expect(body.content).toBe('export const owner = "first";\n');
        });

        it('skips a removed member while probing a relative path', async () => {
            const srv = await startServer();
            const removedDir = createExternalDir('.file-preview-removed-first-match-');
            const liveDir = createExternalDir('.file-preview-live-second-match-');
            const removedId = await registerWorkspace(srv, removedDir, 'preview-removed-first-match');
            const liveId = await registerWorkspace(srv, liveDir, 'preview-live-second-match');
            const groupId = await createRepoGroup(srv, [removedId, liveId]);
            const relativePath = path.join('src', 'shared.ts');
            for (const [root, owner] of [[removedDir, 'removed'], [liveDir, 'live']] as const) {
                const memberFile = path.join(root, relativePath);
                fs.mkdirSync(path.dirname(memberFile), { recursive: true });
                fs.writeFileSync(memberFile, `export const owner = "${owner}";\n`, 'utf-8');
            }
            const removeRes = await request(`${srv.url}/api/workspaces/${removedId}`, { method: 'DELETE' });
            expect(removeRes.status).toBe(204);

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(relativePath)}&lines=0`
            );

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.path).toBe(path.join(liveDir, relativePath));
            expect(body.resolvedWorkspaceId).toBe(liveId);
            expect(body.content).toBe('export const owner = "live";\n');
        });

        it('lists every attempted live-member candidate when a relative path is missing', async () => {
            const srv = await startServer();
            const firstDir = createExternalDir('.file-preview-first-miss-');
            const secondDir = createExternalDir('.file-preview-second-miss-');
            const firstId = await registerWorkspace(srv, firstDir, 'preview-first-miss');
            const secondId = await registerWorkspace(srv, secondDir, 'preview-second-miss');
            const groupId = await createRepoGroup(srv, [firstId, secondId]);
            const relativePath = path.join('src', 'missing.ts');

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(relativePath)}`
            );

            expect(res.status).toBe(404);
            const error = JSON.parse(res.body).error as string;
            const firstCandidate = path.join(firstDir, relativePath);
            const secondCandidate = path.join(secondDir, relativePath);
            expect(error).toContain(firstCandidate);
            expect(error).toContain(secondCandidate);
            expect(error.indexOf(firstCandidate)).toBeLessThan(error.indexOf(secondCandidate));
        });

        it.each(['', '&resolve=true', '&download=true'])('does not let a relative group path escape every member root (%s)', async query => {
            const srv = await startServer();
            const containerDir = createExternalDir('.file-preview-member-container-');
            const memberDir = path.join(containerDir, 'member');
            fs.mkdirSync(memberDir);
            const memberId = await registerWorkspace(srv, memberDir, 'preview-contained-member');
            const groupId = await createRepoGroup(srv, [memberId]);
            fs.writeFileSync(path.join(containerDir, 'secret.ts'), 'secret\n', 'utf-8');

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(path.join('..', 'secret.ts'))}${query}`
            );

            expect(res.status).toBe(403);
            expect(JSON.parse(res.body).error).toContain('outside project member workspaces');
        });

        it('rejects a path inside a member whose root is missing', async () => {
            const srv = await startServer();
            const memberDir = createExternalDir('.file-preview-missing-member-');
            const memberId = await registerWorkspace(srv, memberDir, 'preview-missing-member');
            const groupId = await createRepoGroup(srv, [memberId]);
            fs.rmSync(memberDir, { recursive: true, force: true });

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(path.join(memberDir, 'secret.ts'))}`
            );

            expect(res.status).toBe(403);
            expect(JSON.parse(res.body).error).toContain('outside workspace');
        });

        it('rejects a path inside a member removed from the workspace registry', async () => {
            const srv = await startServer();
            const memberDir = createExternalDir('.file-preview-removed-member-');
            const memberId = await registerWorkspace(srv, memberDir, 'preview-removed-member');
            const groupId = await createRepoGroup(srv, [memberId]);
            const memberFile = path.join(memberDir, 'secret.ts');
            fs.writeFileSync(memberFile, 'secret\n', 'utf-8');
            const removeRes = await request(`${srv.url}/api/workspaces/${memberId}`, { method: 'DELETE' });
            expect(removeRes.status).toBe(204);

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(memberFile)}`
            );

            expect(res.status).toBe(403);
            expect(JSON.parse(res.body).error).toContain('outside workspace');
        });

        it('rejects a path outside the group root and every member root', async () => {
            const srv = await startServer();
            const memberDir = createExternalDir('.file-preview-member-');
            const outsideDir = createExternalDir('.file-preview-outsider-');
            const memberId = await registerWorkspace(srv, memberDir, 'preview-member');
            const groupId = await createRepoGroup(srv, [memberId]);
            const outsideFile = path.join(outsideDir, 'outside.ts');
            fs.writeFileSync(outsideFile, 'outside\n', 'utf-8');

            const res = await request(
                `${srv.url}/api/workspaces/${groupId}/files/preview?path=${encodeURIComponent(outsideFile)}`
            );

            expect(res.status).toBe(403);
            expect(JSON.parse(res.body).error).toContain('outside workspace');
        });

        it('does not widen read access for a non-group workspace', async () => {
            const srv = await startServer();
            const workspaceRoot = createExternalDir('.file-preview-regular-workspace-');
            const outsideDir = createExternalDir('.file-preview-regular-outside-');
            const wsId = await registerWorkspace(srv, workspaceRoot, 'preview-regular-workspace');
            const outsideFile = path.join(outsideDir, 'outside.ts');
            fs.writeFileSync(outsideFile, 'outside\n', 'utf-8');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(outsideFile)}`
            );

            expect(res.status).toBe(403);
            expect(JSON.parse(res.body).error).toContain('outside workspace');
        });
    });

    // ========================================================================
    // Edge Cases
    // ========================================================================

    describe('GET /api/workspaces/:id/files/preview — Edge Cases', () => {
        it('caps lines at 500 max', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const lines = Array.from({ length: 1000 }, (_, i) => `Line ${i + 1}`);
            const fullPath = createFile('big.txt', lines.join('\n'));

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}&lines=999`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.lines).toHaveLength(500);
            expect(body.truncated).toBe(true);
        });

        it('handles empty files', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fullPath = createFile('empty.txt', '');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.lines).toHaveLength(0);
            expect(body.truncated).toBe(false);
        });

        it('handles files in nested subdirectories', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fullPath = createFile('deep/nested/dir/file.py', 'print("hello")');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.fileName).toBe('file.py');
            expect(body.language).toBe('py');
        });

        it('handles invalid lines parameter gracefully', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const fullPath = createFile('test.txt', 'line1\nline2\nline3');

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}&lines=abc`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            // Invalid lines defaults to 20
            expect(body.lines.length).toBeLessThanOrEqual(20);
        });

        it('rejects various non-image binary extensions', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const binaryExts = ['.pdf', '.zip', '.exe', '.dll', '.woff2'];
            for (const ext of binaryExts) {
                const fullPath = createFile(`test${ext}`, 'data');
                const res = await request(
                    `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
                );
                expect(res.status).toBe(400);
            }
        });

        it('returns image preview for image binary extensions', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const imageExts = ['.jpg', '.png', '.gif', '.svg', '.webp'];
            for (const ext of imageExts) {
                const fullPath = createFile(`test-img${ext}`, 'data');
                const res = await request(
                    `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(fullPath)}`
                );
                expect(res.status).toBe(200);
                const body = JSON.parse(res.body);
                expect(body.type).toBe('image');
            }
        });

        it('returns empty entries for empty directory', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const dirPath = path.join(workspaceDir, 'empty-dir');
            fs.mkdirSync(dirPath, { recursive: true });

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(dirPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.type).toBe('directory');
            expect(body.entries).toHaveLength(0);
            expect(body.totalEntries).toBe(0);
            expect(body.truncated).toBe(false);
        });

        it('truncates directory entries beyond 30', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const dirPath = path.join(workspaceDir, 'big-dir');
            fs.mkdirSync(dirPath, { recursive: true });
            for (let i = 0; i < 40; i++) {
                fs.writeFileSync(path.join(dirPath, `file-${String(i).padStart(3, '0')}.txt`), '');
            }

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(dirPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.type).toBe('directory');
            expect(body.entries).toHaveLength(30);
            expect(body.totalEntries).toBe(40);
            expect(body.truncated).toBe(true);
        });

        it('sorts directory entries: directories first, then files, alphabetical', async () => {
            const srv = await startServer();
            const wsId = await registerWorkspace(srv, workspaceDir);

            const dirPath = path.join(workspaceDir, 'mixed-dir');
            fs.mkdirSync(dirPath, { recursive: true });
            fs.writeFileSync(path.join(dirPath, 'zebra.ts'), '');
            fs.writeFileSync(path.join(dirPath, 'alpha.ts'), '');
            fs.mkdirSync(path.join(dirPath, 'zoo'), { recursive: true });
            fs.mkdirSync(path.join(dirPath, 'aaa'), { recursive: true });

            const res = await request(
                `${srv.url}/api/workspaces/${wsId}/files/preview?path=${encodeURIComponent(dirPath)}`
            );
            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.entries.map((e: any) => e.name)).toEqual(['aaa', 'zoo', 'alpha.ts', 'zebra.ts']);
            expect(body.entries[0].isDirectory).toBe(true);
            expect(body.entries[1].isDirectory).toBe(true);
            expect(body.entries[2].isDirectory).toBe(false);
            expect(body.entries[3].isDirectory).toBe(false);
        });
    });
});
