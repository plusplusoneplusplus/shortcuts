/**
 * GitService.GetStatus{notes_mirror} / Run{sync_notes_mirror}: My Work's notes mirror state
 * and sync-now, against a remote in a temp folder.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createCocTransport, GitService } from '@plusplusoneplusplus/coc-api';
import { getNotesRoot } from '../../src/server/notes/notes-paths';
import { writeRepoPreferences } from '../../src/server/preferences-handler';
import { createExecutionServer, type RustServer } from '../helpers/rust-server';
import { safeRm } from '../helpers/safe-rm';

const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('it was answered'); }, err => ConnectError.from(err));

describe('GitService notes mirror', { timeout: 60_000 }, () => {
    let dataDir: string;
    let remote: string;
    let server: RustServer;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-git-mirror-'));
        remote = path.join(dataDir, 'remote.git');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
        server = await createExecutionServer({ dataDir });
    });
    afterEach(async () => {
        await server.close();
        await safeRm(dataDir);
    });

    const git = () => createClient(GitService, createCocTransport({ baseUrl: server.url }));
    const status = async (repoId = 'my_work') => (await git().getStatus({ repoId, notesMirror: true })).notesMirror;
    const sync = (repoId = 'my_work') => git().run({ repoId, op: { case: 'syncNotesMirror', value: {} } });

    it('is idle and disabled without a remote, and refuses to sync', async () => {
        const mirror = await status();
        expect(mirror).toMatchObject({ enabled: false, inProgress: false, lastError: '', pushPending: false });
        expect(mirror?.lastSyncTime).toBeUndefined();
        expect(mirror?.reconcileReport).toBeUndefined();
        expect(mirror?.lastResolution).toBeUndefined();
        expect((await failure(sync())).code).toBe(Code.FailedPrecondition);
    });

    it('is only there for My Work', async () => {
        expect((await failure(status('repo-1'))).code).toBe(Code.NotFound);
        expect((await failure(sync('repo-1'))).code).toBe(Code.NotFound);
        expect((await failure(status(''))).code).toBe(Code.InvalidArgument);
    });

    it('syncs now against the configured remote and answers the new state', async () => {
        const notes = getNotesRoot(dataDir, 'my_work');
        fs.mkdirSync(notes, { recursive: true });
        fs.writeFileSync(path.join(notes, 'a.md'), '# A\n');
        writeRepoPreferences(dataDir, 'my_work', { sync: { gitRemote: remote } });
        const { success, notesMirror } = await sync();
        expect(success).toBe(true);
        expect(notesMirror).toMatchObject({ inProgress: false, lastError: '', pushPending: false, lastPushError: '' });
        expect(notesMirror?.lastSyncTime).toBeDefined();
        expect(execFileSync('git', ['ls-tree', '-r', '--name-only', 'main'], { cwd: remote, encoding: 'utf-8' })).toContain('a.md');
    });

    it('reports why a sync failed', async () => {
        writeRepoPreferences(dataDir, 'my_work', { sync: { gitRemote: path.join(dataDir, 'nowhere.git') } });
        const { notesMirror } = await sync();
        expect(notesMirror?.lastError).toContain('nowhere.git');
        expect(notesMirror?.lastSyncTime).toBeUndefined();
    });
});
