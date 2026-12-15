import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { GitService, NotesMirrorSchema, createCocClient, createCocTransport, createNotesMirrorFacade, notesMirrorJson } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('notes mirror compat facade', () => {
    let server: MockCocServer;
    const facade = () => createNotesMirrorFacade(createCocClient(GitService, createCocTransport({ baseUrl: server.url })));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('answers the REST SyncStatus shape for My Work and syncs now', async () => {
        const before = await facade().getStatus('my_work');
        expect(before).toMatchObject({ enabled: true, inProgress: false, lastError: null, reconcileReport: null, lastResolution: null, pushPending: false });
        const after = await facade().trigger('my_work');
        expect(Date.parse(after.lastSyncTime!)).toBeGreaterThanOrEqual(Date.parse(before.lastSyncTime!));
    });

    it('refuses workspaces without a notes mirror', async () => {
        const err = await facade().getStatus('repo-shortcuts').catch(e => e);
        expect(ConnectError.from(err).code).toBe(Code.NotFound);
    });

    it('maps reports and leaves nulls for unset fields', () => {
        const at = new Date('2026-12-01T10:00:00.000Z');
        const json = notesMirrorJson(create(NotesMirrorSchema, {
            enabled: true,
            lastSyncTime: timestampFromDate(at),
            reconcileReport: { counts: { combined: 2 }, total: 5, combined: ['a.md'], flagged: [{ path: 'x.png', localVariantPath: 'x.local.png' }], mergedCommit: 'abc', reconciledAt: timestampFromDate(at) },
            lastResolution: { resolvedAt: timestampFromDate(at), files: [{ path: 'a.md', strategy: 'ai' }], commit: 'def' },
        }));
        expect(json.lastSyncTime).toBe(at.toISOString());
        expect(json.reconcileReport).toEqual({
            counts: { identical: 0, addedFromLocal: 0, keptFromRemote: 0, combined: 2, keptBothBinary: 0 },
            total: 5, combined: ['a.md'], flagged: [{ path: 'x.png', localVariantPath: 'x.local.png' }],
            backupTag: null, mergedCommit: 'abc', reconciledAt: at.toISOString(),
        });
        expect(json.lastResolution).toEqual({ resolvedAt: at.toISOString(), files: [{ path: 'a.md', strategy: 'ai' }], commit: 'def' });
        expect(json.lastPushError).toBeNull();
    });
});
