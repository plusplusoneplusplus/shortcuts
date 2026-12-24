/**
 * With COC_STORE_OWNER_NOTES_SYNC=server the notes' commits and sync are
 * coc-server's: this server starts nothing and passes on what its clients ask.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const front = vi.hoisted(() => ({ owner: 'server', call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<object>(),
    storeOwner: () => front.owner,
    internalChannel: () => ({ call: front.call }),
}));

import { NotesGitError } from '@plusplusoneplusplus/coc-native';
import { notesGitOps } from '../../src/server/notes/git/notes-git-ops';
import { createNotesAutoCommits, NotesGitTimerManager } from '../../src/server/notes/git/notes-git-timer-manager';
import { writeRepoPreferences } from '../../src/server/preferences-handler';
import { applyRepoPreferencesLiveEffects } from '../../src/server/preferences/live-effects';
import { FrontSyncEngine } from '../../src/server/sync/sync-engine';

describe('notes sync in coc-server', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-notes-front-'));
        front.owner = 'server';
        front.call.mockReset();
    });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('leaves the automatic commits to it, and asks it for the last one', async () => {
        writeRepoPreferences(dataDir, 'r1', { notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 5000 } } });
        const commits = createNotesAutoCommits();
        await commits.startAll({ getWorkspaces: async () => [{ id: 'r1' }] } as never, dataDir);
        expect(front.call).not.toHaveBeenCalled();

        await commits.configureWorkspace('r1', dataDir);
        expect(front.call).toHaveBeenLastCalledWith('notes_sync', 'changed', { repoId: 'r1' });

        front.call.mockResolvedValueOnce({ committedAt: '2026-01-01T00:00:00.000Z', error: null });
        expect(await commits.status('r1', dataDir)).toEqual({
            enabled: true, intervalMs: 5000, lastCommittedAt: '2026-01-01T00:00:00.000Z', error: null, gitInitialized: false,
        });

        front.call.mockRejectedValue(new Error('coc-server is not there'));
        await expect(commits.status('r1', dataDir)).rejects.toThrow('coc-server is not there');

        front.owner = 'node';
        expect(createNotesAutoCommits()).toBeInstanceOf(NotesGitTimerManager);
    });

    it('passes on sync, reset and deinit, and their refusals', async () => {
        const ops = notesGitOps(dataDir, 'r1');
        const synced = { branch: 'main', committed: false, pulled: true, pushed: false };
        front.call.mockResolvedValueOnce({ done: synced });
        expect(await ops.sync()).toEqual(synced);
        front.call.mockResolvedValueOnce({ done: { branch: 'main' } });
        expect(await ops.resetFromOrigin()).toEqual({ branch: 'main' });
        front.call.mockResolvedValueOnce({ done: null });
        await ops.deinit();
        expect(front.call.mock.calls.map(([store, op, body]) => [store, op, body])).toEqual(
            ['sync', 'resetFromOrigin', 'deinit'].map(op => ['notes_sync', 'run', { repoId: 'r1', op }]));

        front.call.mockResolvedValueOnce({ refused: { status: 409, message: 'conflict' } });
        const refused = await ops.sync().catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(NotesGitError);
        expect(refused).toMatchObject({ status: 409, message: 'conflict' });
        front.call.mockResolvedValueOnce({ refused: { status: null, message: 'broken' } });
        const broken = await ops.sync().catch((error: unknown) => error);
        expect(broken).not.toBeInstanceOf(NotesGitError);
        expect(broken).toMatchObject({ message: 'broken' });
    });

    it('tells it about a changed remote, and syncs through it', async () => {
        const engine = new FrontSyncEngine('my_work');
        applyRepoPreferencesLiveEffects({
            workspaceId: 'my_work', preferences: { sync: { gitRemote: 'r' } }, patch: { sync: { gitRemote: 'r' } }, kind: 'patch', getSyncEngine: () => engine,
        });
        expect(front.call).toHaveBeenLastCalledWith('notes_sync', 'changed', { repoId: 'my_work', sync: true });
        front.call.mockResolvedValue({ enabled: true });
        expect(await engine.getStatus()).toEqual({ enabled: true });
        expect(await engine.triggerSync()).toEqual({ enabled: true });
        expect(front.call.mock.calls.slice(1).map(([, op]) => op)).toEqual(['mirror', 'sync_mirror']);
    });
});
