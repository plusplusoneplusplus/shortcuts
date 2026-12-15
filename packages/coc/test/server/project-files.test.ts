/**
 * Project files: the shared `files/` folder of a project and its pins.
 * - path guard (`resolveProjectFilePath`): no `..`, absolute paths or symlinks out
 * - FileService PROJECT_FILES root: list, upload, folder, move (pins follow), pin, delete (pins drop)
 * - REST: read/download raw bytes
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
import { RootKind } from '@plusplusoneplusplus/coc-api';
import { fileRpcClient, wire } from './helpers/file-rpc';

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
    let origin: string;
    const raw = (query: string, project = groupId) => request(`${origin}/api/raw?root=project-files&id=${project}&${query}`);
    let groupId: string;
    let root: string;
    let events: Array<{ workspaceId: string; action: string }>;
    let rpc: ReturnType<typeof fileRpcClient>;
    const at = (project: string) => ({ kind: RootKind.PROJECT_FILES, id: project });
    const list = (project: string, folder: string) => rpc.listFiles({ root: at(project), path: folder });
    const pins = async () => (await rpc.listFiles({ root: at(groupId), recursive: true })).files.filter(f => f.pinned).map(f => f.path);
    const pin = (p: string, pinned: boolean) => rpc.updateFile({ root: at(groupId), path: p, file: { pinned }, updateMask: { paths: ['pinned'] } });
    const move = (from: string, to: string) => rpc.updateFile({ root: at(groupId), path: from, file: { path: to }, updateMask: { paths: ['path'] } });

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
        origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        rpc = fileRpcClient({ dataDir, onPinsChanged: id => events.push({ workspaceId: id, action: 'updated' }) });
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const upload = (filePath: string, text: string) => wire(rpc.createFile({ root: at(groupId), path: filePath, content: Buffer.from(text).toString('base64'), binary: true }));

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
        expect(await list(groupId, '')).toMatchObject({ rootPath: root, files: [], storage: { usedBytes: 0n } });
        expect(await pins()).toEqual([]);
    });

    it('uploads, lists folders first, reads and downloads a file', async () => {
        expect((await upload('notes/plan.md', '# Plan')).status).toBe(200);
        expect((await upload('b.txt', 'bee')).status).toBe(200);
        const top = await list(groupId, '');
        expect(top.files.map(e => [e.path, e.isDir])).toEqual([['notes', true], ['b.txt', false]]);
        expect(top.storage?.usedBytes).toBe(BigInt('# Plan'.length + 'bee'.length));
        const inner = await list(groupId, 'notes');
        expect(inner.files).toMatchObject([{ path: 'notes/plan.md', name: 'plan.md', isDir: false, size: 6n }]);

        const read = await raw('path=notes%2Fplan.md');
        expect(read.status).toBe(200);
        expect(read.body).toBe('# Plan');
        expect(read.headers['content-type']).toContain('text/markdown');
        expect(read.headers['x-content-type-options']).toBe('nosniff');
        expect(read.headers['content-security-policy']).toBeTruthy();
        const download = await raw('download=1&path=b.txt');
        expect(download.headers['content-disposition']).toBe("attachment; filename*=UTF-8''b.txt");
    });

    it('refuses paths outside the folder and missing files', async () => {
        expect((await upload('../escape.txt', 'x')).status).toBe(400);
        expect(fs.existsSync(path.join(dataDir, 'repos', groupId, 'escape.txt'))).toBe(false);
        expect((await raw('path=..%2Fgroup.json')).status).toBe(400);
        expect((await raw('path=nope.txt')).status).toBe(404);
        expect((await wire(list('group-missing', ''))).status).toBe(404);
        expect((await raw('path=a.txt', 'group-missing')).status).toBe(404);
    });

    it('pins a file, follows it through a folder move, and drops it on delete', async () => {
        await upload('specs/api.md', 'spec');
        expect((await wire(pin('nope.md', true))).status).toBe(404);
        await pin('specs/api.md', true);
        expect(await pins()).toEqual(['specs/api.md']);
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toEqual(['specs/api.md']);
        expect(events.at(-1)).toMatchObject({ workspaceId: groupId, action: 'updated' });

        await move('specs', 'docs/specs');
        expect(await pins()).toEqual(['docs/specs/api.md']);
        expect(fs.readFileSync(path.join(root, 'docs', 'specs', 'api.md'), 'utf-8')).toBe('spec');
        expect((await wire(move('docs', 'docs/inner'))).status).toBe(400);

        await rpc.deleteFile({ root: at(groupId), path: 'docs' });
        expect(await pins()).toEqual([]);
        expect(fs.existsSync(path.join(root, 'docs'))).toBe(false);
        expect(readRepoGroup(dataDir, groupId)?.pinnedFiles).toBeUndefined();
    });

    it('creates folders and refuses to overwrite on move', async () => {
        expect((await rpc.createFile({ root: at(groupId), path: 'out', isDir: true })).file).toMatchObject({ path: 'out', isDir: true });
        await upload('a.txt', 'a');
        await upload('b.txt', 'b');
        expect((await wire(move('a.txt', 'b.txt'))).status).toBe(409);
        expect((await wire(move('a.txt', 'out/a.txt'))).status).toBe(200);
        expect(fs.readFileSync(path.join(root, 'out', 'a.txt'), 'utf-8')).toBe('a');
    });

    it('reports free disk space when the platform can tell', () => {
        fs.mkdirSync(root, { recursive: true });
        const storage = projectFilesStorage(root);
        expect(storage.usedBytes).toBe(0);
        if (storage.freeBytes !== undefined) expect(storage.freeBytes).toBeGreaterThan(0);
    });
});
