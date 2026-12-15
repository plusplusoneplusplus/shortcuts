/**
 * A workspace id with a slash in it is looked up as one id.
 *
 * `/api/raw` names the workspace in the query (`id=repo%2Fa`), so a slash
 * inside it is part of the id: a request for an unknown one is a 404 about
 * the workspace.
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

    it('looks up a workspace id with a slash as one id', async () => {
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

        const query = new URLSearchParams({ root: 'notes', id: 'repo/a', path: '.attachments/a.png' });
        const response = await fetch(`${server.url}/api/raw?${query}`);
        expect(response.status).toBe(404);
        expect(JSON.stringify(await response.json())).toContain('Workspace');
    });
});
