/**
 * An encoded slash in a workspace id stays inside one route segment.
 *
 * The dashboard client encodes workspace ids with `encodePathSegment`, so
 * `repo/a` reaches the server as `repo%2Fa`. The notes image route must match
 * it as one id (a 404 about the workspace), not miss the route entirely.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { createExecutionServer, type ExecutionServer } from '../../../src/server';
import { createProcessStore } from '../../../src/config';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

describe('notes image route workspace encoding', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string | undefined;
    let store: { close?: () => void } | undefined;

    afterEach(async () => {
        await server?.close();
        store?.close?.();
        if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
        server = undefined;
        dataDir = undefined;
        store = undefined;
    });

    it('keeps slashes inside encoded workspace ids as one route segment', async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-notes-encoding-'));
        const processStore = createProcessStore(dataDir, 'sqlite');
        store = processStore as { close?: () => void };
        server = await createExecutionServer({
            port: 0,
            host: '127.0.0.1',
            dataDir,
            store: processStore,
            aiService: createMockSDKService().service as any,
            queue: { autoStart: false },
            fileConfig: {
                queue: { autoStart: false },
                terminal: { enabled: false },
                skills: { autoUpdate: false, defaultSkills: [] },
            },
        } as Parameters<typeof createExecutionServer>[0]);

        const response = await fetch(`${server.url}/api/workspaces/${encodeURIComponent('repo/a')}/notes/image`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ fileName: 'a.png', data: 'aGk=' }),
        });
        expect(response.status).toBe(404);
        expect(JSON.stringify(await response.json())).toContain('Workspace');
    });
});
