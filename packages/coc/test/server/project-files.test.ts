/**
 * Project files: the shared `files/` folder of a project and its pins.
 * - path guard (`resolveProjectFilePath`): no `..`, absolute paths or symlinks out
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
import { createRepoGroup, projectFilesRoot } from '../../src/server/workspaces/repo-group-workspace';
import { ProjectFilePathError, projectFilesStorage, resolveProjectFilePath } from '@plusplusoneplusplus/coc-native';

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

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-files-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const ws = await createRepoGroup(dataDir, store, { name: 'Files', members: [] });
        groupId = ws.id;
        root = projectFilesRoot(dataDir, groupId);
        const routes: Route[] = [];
        registerRepoGroupRoutes(routes, store, dataDir, {});
        server = http.createServer(createRequestHandler({ routes, spaHtml: () => '<html></html>' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const write = (filePath: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, filePath)), { recursive: true });
        fs.writeFileSync(path.join(root, filePath), text);
    };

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

    it('reads and downloads a file', async () => {
        write('notes/plan.md', '# Plan');
        write('b.txt', 'bee');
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
        expect((await raw('path=..%2Fgroup.json')).status).toBe(400);
        expect((await raw('path=nope.txt')).status).toBe(404);
        expect((await raw('path=a.txt', 'group-missing')).status).toBe(404);
    });

    it('reports free disk space when the platform can tell', () => {
        fs.mkdirSync(root, { recursive: true });
        const storage = projectFilesStorage(root);
        expect(storage.usedBytes).toBe(0);
        if (storage.freeBytes !== undefined) expect(storage.freeBytes).toBeGreaterThan(0);
    });
});
