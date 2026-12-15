/**
 * Notes auto-commit over RPC: turned on and off with the WORKSPACE setting
 * `notesGit.autoCommit` (SettingService), reported by GitService.GetStatus
 * with `notes: true`. The timer follows the setting as soon as it is written.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { GitService, SettingScopeKind, SettingService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../src/server/index';
import { workspaceRequest } from '../helpers/workspace-rpc-request';
import { safeRm } from '../helpers/safe-rm';
import type { ExecutionServer } from '../../src/server/types';
import { getNotesRoot } from '../../src/server/notes/notes-paths';
import { DEFAULT_AUTOCOMMIT_INTERVAL_MS } from '../../src/server/notes/git/notes-git-timer-manager';

describe('notes auto-commit over RPC', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let workspaceDir: string;
    const wsId = 'autocommit-test-ws';

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autocommit-rpc-'));
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autocommit-ws-'));
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        // Windows can still hold git handles from the last interval commit.
        await safeRm(dataDir);
        await safeRm(workspaceDir);
    });

    async function start() {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        const res = await workspaceRequest(`${server.url}/api/workspaces`, {
            method: 'POST',
            body: JSON.stringify({ id: wsId, name: 'Test Workspace', rootPath: workspaceDir }),
        });
        expect(res.status).toBe(201);
        const transport = createCocTransport({ baseUrl: server.url });
        const settings = createCocClient(SettingService, transport);
        const git = createCocClient(GitService, transport);
        return {
            write: (notesGit: JsonValue) => settings.updateSettings({
                scope: { kind: SettingScopeKind.WORKSPACE, id: wsId },
                values: { notesGit: fromJson(ValueSchema, notesGit) },
            }),
            status: async () => (await git.getStatus({ repoId: wsId, notes: true })).autoCommit,
            init: () => git.run({ repoId: wsId, notes: true, op: { case: 'init', value: {} } }),
            changes: async () => (await git.getStatus({ repoId: wsId, notes: true })).changes,
        };
    }

    it('reports auto-commit off with the default interval when never set', async () => {
        const rpc = await start();
        expect(await rpc.status()).toMatchObject({
            enabled: false,
            intervalMs: BigInt(DEFAULT_AUTOCOMMIT_INTERVAL_MS),
            error: '',
            gitInitialized: false,
        });
    });

    it('commits on the interval once the setting turns it on, and reports the last commit', async () => {
        const rpc = await start();
        await rpc.init();
        fs.writeFileSync(path.join(getNotesRoot(dataDir, wsId), 'a.md'), '# A\n');
        await rpc.write({ enabled: true, autoCommit: { enabled: true, intervalMs: 50 } });
        expect(await rpc.status()).toMatchObject({ enabled: true, intervalMs: 50n, gitInitialized: true });
        await expect.poll(async () => (await rpc.status())?.lastCommittedAt, { timeout: 10_000 }).toBeDefined();
    });

    it('uses the default interval when the setting leaves it out', async () => {
        const rpc = await start();
        await rpc.write({ enabled: false, autoCommit: { enabled: true } });
        expect(await rpc.status()).toMatchObject({ enabled: true, intervalMs: BigInt(DEFAULT_AUTOCOMMIT_INTERVAL_MS) });
    });

    it('stops committing when the setting turns it off', async () => {
        const rpc = await start();
        await rpc.init();
        const notesDir = getNotesRoot(dataDir, wsId);
        await rpc.write({ enabled: true, autoCommit: { enabled: true, intervalMs: 50 } });
        await rpc.write({ enabled: true, autoCommit: { enabled: false } });
        expect((await rpc.status())?.enabled).toBe(false);
        fs.writeFileSync(path.join(notesDir, 'b.md'), '# B\n');
        await new Promise(r => setTimeout(r, 300));
        const changes = (await rpc.changes()).map(c => c.path);
        expect(changes).toContain('b.md');
    });

    it('says whether the notes folder is a git repo', async () => {
        const rpc = await start();
        await rpc.init();
        expect((await rpc.status())?.gitInitialized).toBe(true);
    });
});
