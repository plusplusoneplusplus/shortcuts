/**
 * The old REST notes sync calls (`client.sync.getStatus` / `trigger`, i.e.
 * `GET /api/workspaces/:id/sync/status` and `POST .../sync/trigger`) over
 * GitService.GetNotesMirror / SyncNotesMirror, answering the REST
 * `SyncStatus` shape. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { GitService, NotesMirror } from './gen/coc/v1/git_pb';

export type NotesMirrorMergeOutcome = 'identical' | 'addedFromLocal' | 'keptFromRemote' | 'combined' | 'keptBothBinary';

export interface NotesMirrorStatusJson {
    enabled: boolean;
    inProgress: boolean;
    lastSyncTime: string | null;
    lastError: string | null;
    reconcileInProgress: boolean;
    reconcileReport: {
        counts: Record<NotesMirrorMergeOutcome, number>;
        total: number;
        combined: string[];
        flagged: { path: string; localVariantPath: string }[];
        backupTag: string | null;
        mergedCommit: string;
        reconciledAt: string;
    } | null;
    pushPending: boolean;
    lastPushError: string | null;
    lastResolution: {
        resolvedAt: string;
        files: { path: string; strategy: 'ai' | 'simple' | 'keptRemoteFallback' }[];
        commit: string;
    } | null;
}

const OUTCOMES: NotesMirrorMergeOutcome[] = ['identical', 'addedFromLocal', 'keptFromRemote', 'combined', 'keptBothBinary'];
const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : null);

/** A NotesMirror in the REST `SyncStatus` shape. */
export function notesMirrorJson(m: NotesMirror | undefined): NotesMirrorStatusJson {
    const r = m?.reconcileReport;
    const res = m?.lastResolution;
    return {
        enabled: m?.enabled ?? false,
        inProgress: m?.inProgress ?? false,
        lastSyncTime: iso(m?.lastSyncTime),
        lastError: m?.lastError || null,
        reconcileInProgress: m?.reconcileInProgress ?? false,
        reconcileReport: r ? {
            counts: Object.fromEntries(OUTCOMES.map(o => [o, r.counts[o] ?? 0])) as Record<NotesMirrorMergeOutcome, number>,
            total: r.total,
            combined: [...r.combined],
            flagged: r.flagged.map(f => ({ path: f.path, localVariantPath: f.localVariantPath })),
            backupTag: r.backupTag || null,
            mergedCommit: r.mergedCommit,
            reconciledAt: iso(r.reconciledAt) ?? '',
        } : null,
        pushPending: m?.pushPending ?? false,
        lastPushError: m?.lastPushError || null,
        lastResolution: res ? {
            resolvedAt: iso(res.resolvedAt) ?? '',
            files: res.files.map(f => ({ path: f.path, strategy: f.strategy as 'ai' | 'simple' | 'keptRemoteFallback' })),
            commit: res.commit,
        } : null,
    };
}

export function createNotesMirrorFacade(rpc: Client<typeof GitService>) {
    return {
        async getStatus(workspaceId: string): Promise<NotesMirrorStatusJson> {
            return notesMirrorJson((await rpc.getNotesMirror({ repoId: workspaceId })).mirror);
        },
        async trigger(workspaceId: string): Promise<NotesMirrorStatusJson> {
            return notesMirrorJson((await rpc.syncNotesMirror({ repoId: workspaceId })).mirror);
        },
    };
}
