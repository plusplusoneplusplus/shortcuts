/**
 * Tests for the description field on PATCH /api/workspaces/:id.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';
import { workspaceRequest } from '../../helpers/workspace-rpc-request';

const request = (url: string, options: { method: string; body: string }) =>
    workspaceRequest(url, options).then(r => ({ ...r, json: () => JSON.parse(r.body) }));

describe.skipIf(rustFrontUnavailable())('PATCH /api/workspaces/:id — description field', () => {
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let store: SqliteProcessStore;

    const WORKSPACE_ID = 'ws-desc-test';

    beforeAll(async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-description-'));
        server = await startFilesServer(dataDir);
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
    }, 60_000);

    afterAll(async () => {
        store?.close();
        await server?.close();
    });

    beforeEach(() => store.registerWorkspace({ id: WORKSPACE_ID, name: 'My Project', rootPath: '/projects/my' }));

    const base = () => server.url;

    it('saves description via PATCH and returns the updated workspace', async () => {
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}`, {
            method: 'PATCH',
            body: JSON.stringify({ description: 'Team ownership: backend infra' }),
        });
        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.workspace.description).toBe('Team ownership: backend infra');
    });

    it('clears description when empty string is sent', async () => {
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}`, {
            method: 'PATCH',
            body: JSON.stringify({ description: '' }),
        });
        expect(res.status).toBe(200);
        const data = res.json();
        // Proto3 can't tell an empty description from none: a cleared one is left out.
        expect(data.workspace.description ?? '').toBe('');
        expect((await store.getWorkspaces()).find(w => w.id === WORKSPACE_ID)?.description ?? '').toBe('');
    });

    it('does not modify description when field is absent from the body', async () => {
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}`, {
            method: 'PATCH',
            body: JSON.stringify({ name: 'Renamed' }),
        });
        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.workspace).not.toHaveProperty('description');
    });

    it('returns 404 for unknown workspace id', async () => {
        const res = await request(`${base()}/api/workspaces/unknown-ws`, {
            method: 'PATCH',
            body: JSON.stringify({ description: 'anything' }),
        });
        expect(res.status).toBe(404);
    });
});
