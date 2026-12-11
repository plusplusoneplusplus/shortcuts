import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DELEGATED_JOBS_COLLECTION, DELEGATED_JOBS_FILE, MAX_RESULT_SUMMARY, DelegatedJobStore,
    type DelegatedJobRegistration, type DelegatedJobResult,
} from '../../../src/server/delegation/delegated-job-store';
import { getRepoDataPath } from '../../../src/server/paths';
import { DocumentCollection } from '../../../src/server/storage/document-collection';
import { createDelegatedJobsDomain } from '../../../src/server/storage/snapshot/delegated-jobs-domain';
import { createDocumentsDomain } from '../../../src/server/storage/snapshot/documents-domain';
import type { StorageSnapshotContext } from '../../../src/server/storage/snapshot/types';
import { sharedTestDatabase } from '../../helpers/test-database';

const registration: DelegatedJobRegistration = {
    id: 'delegation-1',
    parent: { workspaceId: 'parent-repo', processId: 'sentinel-1' },
    child: { workspaceId: 'child-repo', processId: 'job-1' },
    title: 'Fix login',
};
const result: DelegatedJobResult = {
    terminalEventId: 'terminal-1', outcome: 'completed', summary: 'Fixed login',
    links: ['#/process/job-1'],
};

describe('DelegatedJobStore', () => {
    let dataDir: string;
    let store: DelegatedJobStore;
    const restart = () => new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir);
    const rows = () => restart().list('parent-repo');
    const legacyFile = () => getRepoDataPath(dataDir, 'parent-repo', DELEGATED_JOBS_FILE);
    const writeLegacy = (raw: string) => {
        fs.mkdirSync(path.dirname(legacyFile()), { recursive: true });
        fs.writeFileSync(legacyFile(), raw);
    };
    const ledgerSql = `collection = '${DELEGATED_JOBS_COLLECTION}' AND workspace_id = 'parent-repo' AND id = 'ledger'`;
    const storedJson = () => sharedTestDatabase(dataDir)
        .prepare(`SELECT json FROM documents WHERE ${ledgerSql}`).get<{ json: string }>()?.json;
    const setStoredJson = (raw: string) => sharedTestDatabase(dataDir)
        .prepare(`UPDATE documents SET json = ? WHERE ${ledgerSql}`).run(raw);

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegated-jobs-'));
        store = restart();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('persists cross-workspace parent/child identity in the parent workspace only', () => {
        store.register(registration);
        expect(rows()[0]).toMatchObject(registration);
        expect(JSON.parse(storedJson()!)).toHaveLength(1);
        expect(fs.existsSync(legacyFile())).toBe(false);
        expect(store.list('child-repo')).toEqual([]);
        const snapshot = store.list('parent-repo');
        snapshot[0].parent.processId = 'other-chat';
        expect(rows()[0].parent.processId).toBe('sentinel-1');
    });

    it('makes registration idempotent without permitting parent/child reassignment', () => {
        const first = store.register(registration);
        expect(store.register({ ...registration, title: 'Renamed' })).toEqual(first);
        expect(() => store.register({ ...registration, parent: { ...registration.parent, processId: 'other' } })).toThrow('another parent or child');
        expect(() => store.register({ ...registration, child: { ...registration.child, workspaceId: 'other' } })).toThrow('another parent or child');
        expect(rows()).toHaveLength(1);
    });

    it.each(['completed', 'failed', 'cancelled', 'capped'] as const)('recovers pending %s results and deduplicates replay', outcome => {
        store.register(registration);
        expect(store.recordResult('parent-repo', registration.id, { ...result, outcome })).toBe(true);
        expect(restart().recordResult('parent-repo', registration.id, result)).toBe(false);
        expect(restart().recordResult('parent-repo', registration.id, { ...result, terminalEventId: 'replayed-as-another-event' })).toBe(false);
        expect(rows()[0].terminal).toEqual({ result: { ...result, outcome }, delivery: { state: 'pending' } });
    });

    it('ignores unrelated jobs and wrong workspace events', () => {
        store.register(registration);
        expect(store.recordResult('parent-repo', 'unrelated', result)).toBe(false);
        expect(store.recordResult('child-repo', registration.id, result)).toBe(false);
        expect(rows()[0].terminal).toBeUndefined();
    });

    it('bounds result data and retains remote and Ralph identities', () => {
        store.register({ ...registration, child: { ...registration.child, serverId: 'remote-server', sessionId: 'ralph-1' } });
        store.recordResult('parent-repo', registration.id, {
            ...result, summary: 'x'.repeat(MAX_RESULT_SUMMARY + 100), reason: 'r'.repeat(2_100),
            links: Array.from({ length: 25 }, (_, n) => `artifact-${n}`),
        });
        expect(rows()[0].child).toMatchObject({ serverId: 'remote-server', sessionId: 'ralph-1' });
        expect(rows()[0].terminal?.result.summary).toHaveLength(MAX_RESULT_SUMMARY);
        expect(rows()[0].terminal?.result.reason).toHaveLength(2_000);
        expect(rows()[0].terminal?.result.links).toHaveLength(20);
    });

    const remoteJob = (originServerIdentity: string): DelegatedJobRegistration => ({
        ...registration,
        child: { ...registration.child, serverId: 'connection-alias' },
        remote: { originServerIdentity, serverIdentity: 'remote-owner', requestId: 'launch-1', kind: 'launch' },
    });

    it('persists exact remote ownership and never upgrades historical rows', () => {
        const job = remoteJob(store.serverIdentity);
        expect(store.register(job)).toMatchObject(job);
        expect(restart().register(job)).toMatchObject(job);
        const historical = { ...job, id: 'untracked', remote: undefined };
        store.register(historical);
        expect(rows().find(row => row.id === 'untracked')?.remote).toBeUndefined();
        expect(() => store.register({ ...historical, remote: job.remote })).toThrow('another parent or child');
        expect(() => store.register({ ...job, remote: { ...job.remote!, serverIdentity: 'replacement-owner' } })).toThrow('another parent or child');
    });

    it('keeps equal raw workspace/process/request IDs separate on different servers', () => {
        const job = remoteJob(store.serverIdentity);
        store.register(job);
        store.register({ ...job, id: 'other-server', remote: { ...job.remote!, serverIdentity: 'other-owner' } });
        expect(rows()).toHaveLength(2);
        expect(() => store.register({ ...job, id: 'same-server-other-alias', child: { ...job.child, serverId: 'other-alias' } }))
            .toThrow('Duplicate remote delegation request');
        expect(rows()).toHaveLength(2);
    });

    it('tracks two follow-ups to the same remote process independently', () => {
        const job = remoteJob(store.serverIdentity);
        for (const [requestId, outcome] of [['turn-1', 'completed'], ['turn-2', 'cancelled']] as const) {
            store.register({ ...job, id: requestId, child: { ...job.child, requestId },
                remote: { ...job.remote!, requestId, kind: 'follow-up' } });
            store.recordResult('parent-repo', requestId, { ...result, terminalEventId: requestId, outcome });
        }
        expect(rows().map(row => [row.child.requestId, row.terminal?.result.outcome]))
            .toEqual([['turn-1', 'completed'], ['turn-2', 'cancelled']]);
    });

    it('requires exact follow-up correlation and a whole-session Ralph registration', () => {
        const job = remoteJob(store.serverIdentity);
        const ralph: DelegatedJobRegistration = { ...job, child: { ...job.child, sessionId: 'session-1' },
            remote: { ...job.remote!, kind: 'ralph' } };
        for (const invalid of [
            { ...job, child: registration.child },
            { ...job, child: { ...job.child, requestId: 'turn-1' } },
            { ...job, remote: { ...job.remote!, kind: 'follow-up' as const } },
            { ...job, child: { ...job.child, requestId: 'other-turn' }, remote: { ...job.remote!, kind: 'follow-up' as const } },
            { ...ralph, child: job.child },
            { ...ralph, child: { ...ralph.child, requestId: 'iteration-1' } },
        ]) expect(() => store.register(invalid)).toThrow('exact turn or whole Ralph session');
        expect(rows()).toEqual([]);
        store.register(ralph);
        expect(() => store.register({ ...ralph, id: 'duplicate-session', remote: { ...ralph.remote!, requestId: 'another-launch' } }))
            .toThrow('Duplicate remote delegation session');
        expect(rows()).toHaveLength(1);
    });

    it('rejects foreign origin registrations and restored ledgers without changing them', () => {
        const job = remoteJob(store.serverIdentity);
        expect(() => store.register({ ...job, remote: { ...job.remote!, originServerIdentity: 'foreign-origin' } }))
            .toThrow('another originating server');
        expect(rows()).toEqual([]);
        const persisted = store.register(job);
        const raw = JSON.stringify([{ ...persisted, remote: { ...persisted.remote!, originServerIdentity: 'foreign-origin' } }]);
        setStoredJson(raw);
        expect(() => restart().list('parent-repo')).toThrow('another originating server');
        expect(storedJson()).toBe(raw);
    });

    it('rejects malformed remote identities and callback routing fields', () => {
        const job = remoteJob(store.serverIdentity);
        for (const remote of [
            { ...job.remote!, serverIdentity: ' ' },
            { ...job.remote!, serverIdentity: 'x'.repeat(513) },
            { ...job.remote!, requestId: '' },
            { ...job.remote!, callbackUrl: 'https://untrusted.invalid' },
        ]) expect(() => store.register({ ...job, remote })).toThrow();
        expect(rows()).toEqual([]);
    });

    it('persists queue admission and delivery without reopening settled outcomes', () => {
        store.register(registration);
        store.recordResult('parent-repo', registration.id, result);
        expect(store.updateDelivery('parent-repo', registration.id, 'pending', { state: 'queued', receiptId: 'review-1' })).toBe(true);
        expect(rows()[0].terminal?.delivery).toEqual({ state: 'queued', receiptId: 'review-1' });
        expect(restart().updateDelivery('parent-repo', registration.id, 'pending', { state: 'failed', reason: 'stale attempt' })).toBe(false);
        expect(() => restart().updateDelivery('parent-repo', registration.id, 'queued', { state: 'delivered', receiptId: 'other' })).toThrow('receipt');
        expect(restart().updateDelivery('parent-repo', registration.id, 'queued', { state: 'delivered', receiptId: 'review-1' })).toBe(true);
        expect(() => store.updateDelivery('parent-repo', registration.id, 'delivered', { state: 'pending' })).toThrow('Invalid');
        expect(store.recordResult('parent-repo', registration.id, result)).toBe(false);
        expect(rows()[0].terminal?.delivery.state).toBe('delivered');
    });

    it('keeps a diagnosable failure for unavailable parents without reopening delivery', () => {
        store.register(registration);
        store.recordResult('parent-repo', registration.id, result);
        store.updateDelivery('parent-repo', registration.id, 'pending', { state: 'failed', reason: 'parent-deleted' });
        expect(rows()[0].terminal?.delivery).toEqual({ state: 'failed', reason: 'parent-deleted' });
        expect(() => restart().updateDelivery('parent-repo', registration.id, 'failed', { state: 'pending' })).toThrow('Invalid');
    });

    it('does not advance state on failed writes and allows a clean retry', () => {
        store.register(registration);
        const put = vi.spyOn(DocumentCollection.prototype, 'put').mockImplementationOnce(() => { throw new Error('disk failure'); });
        expect(() => store.recordResult('parent-repo', registration.id, result)).toThrow('disk failure');
        put.mockRestore();
        expect(rows()[0].terminal).toBeUndefined();
        expect(store.recordResult('parent-repo', registration.id, result)).toBe(true);
    });

    it('rejects corrupt, duplicate, or mis-scoped stored rows without overwriting them', () => {
        const job = store.register(registration);
        for (const raw of ['invalid JSON', JSON.stringify([job, job]), JSON.stringify([{ ...job, parent: { ...job.parent, workspaceId: 'wrong' } }])]) {
            setStoredJson(raw);
            expect(() => restart().register(registration)).toThrow();
            expect(storedJson()).toBe(raw);
        }
    });

    it('imports a valid legacy JSON ledger once and deletes the file', () => {
        const job = restart().register(registration);
        sharedTestDatabase(dataDir).prepare(`DELETE FROM documents WHERE ${ledgerSql}`).run();
        writeLegacy(JSON.stringify([job]));
        expect(rows()).toEqual([job]);
        expect(fs.existsSync(legacyFile())).toBe(false);
        expect(JSON.parse(storedJson()!)).toEqual([job]);
    });

    it('keeps the stored ledger over a leftover legacy file', () => {
        const job = store.register(registration);
        writeLegacy(JSON.stringify([{ ...job, title: 'Stale copy' }]));
        expect(rows()).toEqual([job]);
        expect(fs.existsSync(legacyFile())).toBe(false);
    });

    it('fails closed on an unreadable legacy ledger and leaves it in place', () => {
        const job = restart().register(registration);
        sharedTestDatabase(dataDir).prepare(`DELETE FROM documents WHERE ${ledgerSql}`).run();
        for (const raw of ['invalid JSON', JSON.stringify([job, job]), JSON.stringify([{ ...job, parent: { ...job.parent, workspaceId: 'wrong' } }])]) {
            writeLegacy(raw);
            expect(() => restart().register(registration)).toThrow();
            expect(fs.readFileSync(legacyFile(), 'utf8')).toBe(raw);
            expect(storedJson()).toBeUndefined();
        }
    });

    it('keeps operational receipts machine-local and clears them with the documents table', async () => {
        store.register(registration);
        const domain = createDelegatedJobsDomain();
        const context = { dataDir, store: { getDatabase: () => sharedTestDatabase(dataDir) } } as unknown as StorageSnapshotContext;
        expect(await domain.collect(context)).toEqual({ data: {}, metadata: {}, warnings: [] });
        writeLegacy('[]');
        const wipe = await domain.planWipe({ ...context });
        expect(wipe.plan).toEqual([legacyFile()]);
        const errors = { errors: [] as string[] };
        await domain.executeWipe({ ...context }, wipe.plan, errors);
        await createDocumentsDomain().executeWipe({ ...context }, undefined, errors);
        expect(errors.errors).toEqual([]);
        expect(fs.existsSync(legacyFile())).toBe(false);
        expect(rows()).toEqual([]);
    });
});
