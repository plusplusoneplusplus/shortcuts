/**
 * GET /api/workspaces lists each project (repo group) with the icon, color and
 * archive state from its group.json, so the Projects look can draw them
 * without one request per project.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import type { Route } from '../../src/server/types';
import { createMockProcessStore, type MockProcessStore } from './helpers/mock-process-store';

vi.mock('child_process', function () { return ({ execSync: vi.fn(() => ''), execFileSync: vi.fn(() => '') }); });

let dataDir: string;
let store: MockProcessStore;
let server: http.Server;
let port: number;

function getJson(urlPath: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET' }, res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))));
        });
        req.on('error', reject);
        req.end();
    });
}

function writeGroup(id: string, file: Record<string, unknown>): void {
    const dir = path.join(dataDir, 'repos', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'group.json'), JSON.stringify(file));
}

beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-project-appearance-'));
    store = createMockProcessStore();
    (store.getWorkspaces as any).mockResolvedValue([
        { id: 'group-styled', name: 'Styled', rootPath: path.join(dataDir, 'repos', 'group-styled'), virtual: true },
        { id: 'group-plain', name: 'Plain', rootPath: path.join(dataDir, 'repos', 'group-plain'), virtual: true },
        { id: 'ws-repo', name: 'repo', rootPath: path.join(dataDir, 'repo') },
    ]);
    writeGroup('group-styled', { name: 'Styled', members: [], icon: 'rocket', color: 'green', archivedAt: '2026-12-12T05:00:00.000Z' });
    writeGroup('group-plain', { name: 'Plain', members: [], icon: 'BAD KEY' });
    const routes: Route[] = [];
    registerApiRoutes(routes, store, undefined, dataDir);
    server = http.createServer(createRouter({ routes, spaHtml: '' }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => { port = (server.address() as any).port; resolve(); }));
});

afterEach(async () => {
    await new Promise(resolve => server.close(() => resolve(undefined)));
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /api/workspaces project appearance', () => {
    it('adds projectIcon, projectColor and archivedAt to projects only', async () => {
        const { workspaces } = await getJson('/api/workspaces');
        const byId = Object.fromEntries(workspaces.map((w: any) => [w.id, w]));
        expect(byId['group-styled']).toMatchObject({ projectIcon: 'rocket', projectColor: 'green', archivedAt: '2026-12-12T05:00:00.000Z' });
        // Malformed keys in a hand-edited file are ignored, not passed through.
        expect(byId['group-plain'].projectIcon).toBeUndefined();
        expect(byId['group-plain'].archivedAt).toBeUndefined();
        expect(byId['ws-repo'].projectIcon).toBeUndefined();
    });

    it('adds each project\'s pin and place in the saved order', async () => {
        writeGroup('group-plain', { name: 'Plain', members: [], pinnedAt: '2026-12-14T00:00:00.000Z' });
        fs.writeFileSync(path.join(dataDir, 'project-order.json'), JSON.stringify({ order: ['group-styled', 'group-plain'] }));
        const { workspaces } = await getJson('/api/workspaces');
        const byId = Object.fromEntries(workspaces.map((w: any) => [w.id, w]));
        // Pinned projects come first.
        expect(byId['group-plain']).toMatchObject({ projectPinned: true, projectSortOrder: 0 });
        expect(byId['group-styled']).toMatchObject({ projectPinned: false, projectSortOrder: 1 });
        expect(byId['ws-repo'].projectSortOrder).toBeUndefined();
    });
});
