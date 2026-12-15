/**
 * useCanvasVersions — per-revision browsing and restore-as-latest.
 *
 * Version history is best-effort: a failed list/fetch leaves the current view
 * untouched rather than surfacing an error. Restore never rewrites history — it
 * writes the old content back as a NEW revision through the normal
 * revision-checked save, so a 409 surfaces the same conflict state as an edit.
 */

import { useCallback, useEffect, useState } from 'react';
import type { CocClient } from '../../../api/coc-client';
import type { File } from '@plusplusoneplusplus/coc-api';
import type { SaveState } from '../canvas-panel-model';
import {
    canvasTypeOf, getCanvasVersion, isRecordConflict, listCanvasVersions, revisionOf, saveCanvas, type CanvasDoc,
} from '../canvasRecords';

export interface UseCanvasVersionsOptions {
    client: CocClient;
    workspaceId: string;
    canvasId: string;
    canvas: CanvasDoc | null;
    canvasRef: React.MutableRefObject<CanvasDoc | null>;
    /** Bumped by useCanvasRecord after each successful load. */
    loadNonce: number;
    /** Adopts the restored canvas as the clean current state. */
    adoptSaved: (saved: CanvasDoc) => void;
    setSaveState: React.Dispatch<React.SetStateAction<SaveState>>;
}

export interface CanvasVersions {
    /** The record's revisions, newest first (`revision`, `name`, `document.lastEditor`, `updatedAt`). */
    versions: File[];
    /** Non-null while browsing an older revision read-only. */
    viewingVersion: CanvasDoc | null;
    /** Revision currently displayed — the browsed one, else the live canvas. */
    viewingRevision: number;
    olderMeta: File | undefined;
    newerMeta: File | undefined;
    restoring: boolean;
    openVersion: (meta: File) => void;
    backToLatest: () => void;
    restore: () => Promise<void>;
}

export function useCanvasVersions({
    client, workspaceId, canvasId, canvas, canvasRef, loadNonce, adoptSaved, setSaveState,
}: UseCanvasVersionsOptions): CanvasVersions {
    const [versions, setVersions] = useState<File[]>([]);
    const [viewingVersion, setViewingVersion] = useState<CanvasDoc | null>(null);
    const [restoring, setRestoring] = useState(false);

    // Reset on canvas switch, before any fetch for the new canvas lands.
    useEffect(() => {
        setViewingVersion(null);
        setVersions([]);
    }, [workspaceId, canvasId]);

    useEffect(() => {
        if (loadNonce === 0 || canvasTypeOf(canvas) === 'copilot-extension') return;
        listCanvasVersions(client, workspaceId, canvasId)
            .then(setVersions)
            .catch(() => { /* version history is best-effort */ });
    }, [workspaceId, canvasId, loadNonce]);

    const viewingRevision = viewingVersion ? revisionOf(viewingVersion) : revisionOf(canvas);
    const olderMeta = versions.find(v => revisionOf(v) < viewingRevision);
    const newerMeta = [...versions].reverse().find(v => revisionOf(v) > viewingRevision);

    const openVersion = useCallback((meta: File) => {
        if (canvas && revisionOf(meta) >= revisionOf(canvas)) {
            setViewingVersion(null);
            return;
        }
        getCanvasVersion(client, workspaceId, canvasId, revisionOf(meta))
            .then(setViewingVersion)
            .catch(() => { /* keep current view on fetch failure */ });
    }, [workspaceId, canvasId, canvas]);

    const backToLatest = useCallback(() => setViewingVersion(null), []);

    const restore = useCallback(async () => {
        const current = canvasRef.current;
        if (!current || canvasTypeOf(current) === 'copilot-extension' || !viewingVersion || restoring) return;
        setRestoring(true);
        try {
            const saved = await saveCanvas(client, workspaceId, canvasId, {
                content: viewingVersion.content,
                baseRevision: revisionOf(current),
            });
            adoptSaved(saved);
            setViewingVersion(null);
            listCanvasVersions(client, workspaceId, canvasId)
                .then(setVersions)
                .catch(() => { /* best-effort */ });
        } catch (err) {
            setSaveState(isRecordConflict(err) ? 'conflict' : 'error');
        } finally {
            setRestoring(false);
        }
    }, [workspaceId, canvasId, viewingVersion, restoring, adoptSaved, setSaveState]);

    return { versions, viewingVersion, viewingRevision, olderMeta, newerMeta, restoring, openVersion, backToLatest, restore };
}
