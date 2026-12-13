/**
 * Project files: the shared `files/` folder of a project and its pins.
 * - path guard (`resolveProjectFilePath`): no `..`, absolute paths or symlinks out
 * - REST: list, upload, read/download, folder, move (pins follow), pin, delete (pins drop)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { registerRepoGroupRoutes } from '../../src/server/workspaces/repo-group-handler';
import { createRequestHandler } from '../../src/server/router';
import type { Route } from '../../src/server/types';
import { createRepoGroup, readRepoGroup, projectFilesRoot } from '../../src/server/workspaces/repo-group-workspace';
import { ProjectFilePathError, projectFilesStorage, resolveProjectFilePath } from '../../src/server/workspaces/project-files';

function request(url: string, options: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const data = options.body !== undefined ? JSON.stringify(options.body) : undefined;
        const req = http.request({
            hostname: parsed.hostname, port: parsed.port, path: parsed.pathname + parsed.search,
            method: options.method ?? 'GET',
            headers: data ? { 'Content-Type': 'application/json' } : undefined,
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8'), headers: res.headers }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

describe('project files', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: http.Server;
    let api: string;
    let groupId: string;
    let root: string;
    let events: Array<{ workspaceId: string; action: string }>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-files-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const ws = await createRepoGroup(dataDir, store, { name: 'Files', members: [] });
        groupId = ws.id;
        root = projectFilesRoot(dataDir, groupId);
        events = [];
        const routes: Route[] = [];
        registerRepoGroupRoutes(routes, store, dataDir, {
            getWsServer: () => ({ broadcastProcessEvent: (event) => { events.push(event); } }),
        });
        server = http.createServer(createRequestHandler({ routes, spaHtml: () => '<html></html>' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/repo-groups/${groupId}/files`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const upload = (filePath: string, text: string) =>
        request(`${api}/content`, { method: 'PUT', body: { path: filePath, contentBase64: Buffer.from(text).toString('base64') } });

    describe('resolveProjectFilePath', () => {
        it('keeps plain relative paths and normalizes separators', () => {
            fs.mkdirSync(root, { recursive: true });
            expect(resolveProjectFilePath(root, 'a\\b/./c.md')).toEqual({ absolute: path.join(root, 'a', 'b', 'c.md'), relative: 'a/b/c.md' });
            expect(resolveProjectFilePath(root, '')).toEqual({ absolute: root, relative: '' });
        });

        it('rejects parent segments, drive roots and NUL bytes', () => {
            for (const bad of ['../x', 'a/../../x', 'C:/x', 'a\0b']) {
                expect(() => resolveProjectFilePath(root, bad)).toThrow(ProjectFilePathError);
            }
        });

        it.skipIf(process.platform === 'win32')('rejects a symlink that leads out of the folder', () => {
            fs.mkdirSync(root, { recursive: true });
            const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'project-files-outside-'));
            try {
                fs.symlinkSync(outside, path.join(root, 'escape'));
                expect(() => resolveProjectFilePath(root, 'escape/secret.txt')).toThrow(ProjectFilePathError);
            } finally {
                fs.rmSync(outside, { recursive: true, force: true });
            }
        });
    });

    it('lists an empty, not yet created folder', async () => {
        const res = await request(api);
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toMatchObject({ path: '', entries: [], pinnedFiles: [], storage: { usedBytes: 0 } });
    });

    it('uploads, lists folders first, reads and downloads a file', async () => {
        expect((await upload('notes/plan.md', '# Plan')).status).toBe(200);
        expect((await upload('b.txt', 'bee')).status).toBe(200);
        const top = JSON.parse((await request(api)).body);
        expect(top.entries.map((e: { path: string; type: string }) => [e.path, e.type])).toEqual([['notes', 'folder'], ['b.txt', 'file']]);
        expect(top.storage.usedBytes).toBe('# Plan'.length + 'bee'.length);
        const inner = JSON.parse((await request(`${api}?path=notes`)).body);
        expect(inner.entries).toMatchObject([{ path: 'notes/plan.md', name: 'plan.md', type: 'file', size: 6 }]);

        const read = await request(`${api}/content?path=notes%2Fplan.md`);
        expect(read.status).toBe(200);
        expect(read.body).toBe('# Plan');
        expect(read.headers['content-type']).toContain('text/markdown');
        expect(read.headers['x-content-type-options']).toBe('nosniff');
        expect(read.headers['content-security-policy']).toBeTruthy();
        const download = await request(`${api}/content?path=b.txt&download=1`);
        expect(download.headers['content-disposition']).toBe("attachment; filename*=UTF-8''b.txt");
    });

    it('refuses paths outside the folder and missing files', async () => {
        expect((await upload('../escape.txt', 'x')).status).toBe(400);
        expect(fs.existsSync(path.join(dataDir, 'repos', groupId, 'escape.txt'))).toBe(false);
        expect((await request(`${api}/content?path=..%2Fgroup.json`)).status).toBe(400);
        expect((await request(`${api}/content?path=nope.txt`)).status).toBe(404);
        expect((await request(`${api.replace(groupId, 'group-missing')}`)).status).toBe(404);
    });

    it('pins a file, follows it through a folder move, and drops it on delete', async () => {
        await upload('specs/api.md', 'spec');
        expect((await request(`${api}/pin`, { method: 'POST', body: { path: 'nope.md', pinned: true } })).status).toBe(404);
        const pinned = await request(`${api}/pin`, { method: 'POST', body: { path: 'specs/api.md', pinned: true } });
        expect(JSON.parse(pinned.body).pinnedFiles).toEqual(['specs/api.md']);
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toEqual(['specs/api.md']);
        expect(events.at(-1)).toMatchObject({ workspaceId: groupId, action: 'updated' });

        const moved = await request(`${api}/move`, { method: 'POST', body: { from: 'specs', to: 'docs/specs' } });
        expect(JSON.parse(moved.body)).toMatchObject({ from: 'specs', to: 'docs/specs', pinnedFiles: ['docs/specs/api.md'] });
        expect(fs.readFileSync(path.join(root, 'docs', 'specs', 'api.md'), 'utf-8')).toBe('spec');
        expect((await request(`${api}/move`, { method: 'POST', body: { from: 'docs', to: 'docs/inner' } })).status).toBe(400);

        const removed = await request(`${api}?path=docs`, { method: 'DELETE' });
        expect(JSON.parse(removed.body)).toEqual({ removed: 'docs', pinnedFiles: [] });
        expect(fs.existsSync(path.join(root, 'docs'))).toBe(false);
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toBeUndefined();
    });

    it('creates folders and refuses to overwrite on move', async () => {
        expect((await request(`${api}/folder`, { method: 'POST', body: { path: 'out' } })).status).toBe(200);
        await upload('a.txt', 'a');
        await upload('b.txt', 'b');
        expect((await request(`${api}/move`, { method: 'POST', body: { from: 'a.txt', to: 'b.txt' } })).status).toBe(400);
        expect((await request(`${api}/move`, { method: 'POST', body: { from: 'a.txt', to: 'out/a.txt' } })).status).toBe(200);
        expect(fs.readFileSync(path.join(root, 'out', 'a.txt'), 'utf-8')).toBe('a');
    });

    it('reports free disk space when the platform can tell', () => {
        fs.mkdirSync(root, { recursive: true });
        const storage = projectFilesStorage(root);
        expect(storage.usedBytes).toBe(0);
        if (storage.freeBytes !== undefined) expect(storage.freeBytes).toBeGreaterThan(0);
    });
});
