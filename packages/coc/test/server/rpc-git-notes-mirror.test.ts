/**
 * GitService.GetStatus{notes_mirror} / Run{sync_notes_mirror}: My Work's notes mirror state
 * and sync-now (formerly GET/POST /api/workspaces/:id/sync/{status,trigger}).
 */

import { describe, it, expect, vi } from 'vitest';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { GitService } from '@plusplusoneplusplus/coc-api';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { registerGitService } from '../../src/server/rpc/git-service';
import { createNotesMirrorOps } from '../../src/server/sync/notes-mirror-ops';
import type { SyncEngine, SyncStatus } from '../../src/server/sync/sync-engine';
import type { PerRepoPreferences } from '../../src/server/preferences-handler';

const REMOTE = { sync: { gitRemote: 'git@github.com:user/notes.git' } } as PerRepoPreferences;

function gitClient(engine: SyncEngine | undefined, prefs: PerRepoPreferences | undefined = undefined, withMirror = true) {
    const transport = createRouterTransport(router => registerGitService(router, {
        store: {} as never,
        ...(withMirror ? { notesMirror: createNotesMirrorOps(() => engine, () => prefs) } : {}),
    }));
    return createClient(GitService, transport);
}

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
    try { await p; return undefined; } catch (err) { return ConnectError.from(err).code; }
}

const STATUS: SyncStatus = {
    enabled: true,
    inProgress: false,
    lastSyncTime: '2026-01-01T00:00:00.000Z',
    lastError: null,
    reconcileInProgress: false,
    reconcileReport: {
        counts: { identical: 3, addedFromLocal: 1, keptFromRemote: 0, combined: 1, keptBothBinary: 1 },
        total: 6,
        combined: ['Plans/a.md'],
        flagged: [{ path: 'img.png', localVariantPath: 'img.local.png' }],
        backupTag: 'sync-backup/1',
        mergedCommit: 'abc123',
        reconciledAt: '2026-01-01T00:00:00.000Z',
    },
    pushPending: true,
    lastPushError: 'rejected',
    lastResolution: { resolvedAt: '2026-01-02T00:00:00.000Z', files: [{ path: 'b.md', strategy: 'simple' }], commit: 'def456' },
};

describe('GitService notes mirror', () => {
    it('answers an idle, disabled mirror when My Work has no engine', async () => {
        const { notesMirror: mirror } = await gitClient(undefined).getStatus({ repoId: 'my_work', notesMirror: true });
        expect(mirror).toMatchObject({ enabled: false, inProgress: false, lastError: '', pushPending: false });
        expect(mirror?.lastSyncTime).toBeUndefined();
        expect(mirror?.reconcileReport).toBeUndefined();
        expect(mirror?.lastResolution).toBeUndefined();
    });

    it('carries the engine status, reports included', async () => {
        const engine = { getStatus: vi.fn().mockReturnValue(STATUS) } as unknown as SyncEngine;
        const { notesMirror: mirror } = await gitClient(engine, REMOTE).getStatus({ repoId: 'my_work', notesMirror: true });
        expect(mirror?.enabled).toBe(true);
        expect(timestampDate(mirror!.lastSyncTime!).toISOString()).toBe('2026-01-01T00:00:00.000Z');
        expect(mirror?.reconcileReport?.counts).toMatchObject({ identical: 3, combined: 1 });
        expect(mirror?.reconcileReport?.flagged[0]).toMatchObject({ path: 'img.png', localVariantPath: 'img.local.png' });
        expect(mirror?.reconcileReport?.backupTag).toBe('sync-backup/1');
        expect(mirror?.lastResolution?.files[0]).toMatchObject({ path: 'b.md', strategy: 'simple' });
        expect(mirror).toMatchObject({ pushPending: true, lastPushError: 'rejected' });
    });

    it('has no mirror for other workspaces', async () => {
        expect(await codeOf(gitClient(undefined).getStatus({ repoId: 'repo-1', notesMirror: true }))).toBe(Code.NotFound);
        expect(await codeOf(gitClient(undefined).run({ repoId: 'repo-1', op: { case: 'syncNotesMirror', value: {} } }))).toBe(Code.NotFound);
        expect(await codeOf(gitClient(undefined).getStatus({ repoId: '', notesMirror: true }))).toBe(Code.InvalidArgument);
    });

    it('refuses to sync without an engine or a git remote', async () => {
        expect(await codeOf(gitClient(undefined, REMOTE).run({ repoId: 'my_work', op: { case: 'syncNotesMirror', value: {} } }))).toBe(Code.FailedPrecondition);
        expect(await codeOf(gitClient({} as SyncEngine, {} as PerRepoPreferences).run({ repoId: 'my_work', op: { case: 'syncNotesMirror', value: {} } }))).toBe(Code.FailedPrecondition);
    });

    it('syncs now against the configured remote and answers the new state', async () => {
        const triggerSync = vi.fn().mockResolvedValue({ ...STATUS, reconcileReport: null, lastResolution: null, pushPending: false, lastPushError: null });
        const { notesMirror: mirror } = await gitClient({ triggerSync } as unknown as SyncEngine, REMOTE).run({ repoId: 'my_work', op: { case: 'syncNotesMirror', value: {} } });
        expect(triggerSync).toHaveBeenCalledWith('git@github.com:user/notes.git');
        expect(mirror).toMatchObject({ enabled: true, pushPending: false, lastPushError: '' });
    });

    it('reports a failed sync as Internal with its message', async () => {
        const triggerSync = vi.fn().mockRejectedValue(new Error('git push failed'));
        const err = await gitClient({ triggerSync } as unknown as SyncEngine, REMOTE).run({ repoId: 'my_work', op: { case: 'syncNotesMirror', value: {} } }).catch(e => ConnectError.from(e));
        expect(err.code).toBe(Code.Internal);
        expect(err.rawMessage).toBe('git push failed');
    });

    it('is Unimplemented on a server without notes mirrors', async () => {
        expect(await codeOf(gitClient(undefined, undefined, false).getStatus({ repoId: 'my_work', notesMirror: true }))).toBe(Code.Unimplemented);
    });
});
