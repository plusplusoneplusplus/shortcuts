/**
 * useCanvasRecord — the canvas panel's data kernel.
 *
 * Owns the concurrency-critical rules that used to be inlined in CanvasPanel:
 *  - workspace-routed load on mount / canvas switch,
 *  - forced reload via `reloadNonce` (pop-out on focus), skipped while dirty,
 *  - live `canvas-updated` reconciliation — refresh in place when clean, flag a
 *    pending remote update when the user has unsaved edits,
 *  - debounced revision-checked autosave with 409 conflict detection, keeping
 *    the dirty mark when the user typed while a save was in flight,
 *  - an explicit `saveNow` that flushes that debounce and reports whether the
 *    draft actually landed, for hosts that must save before closing.
 *
 * The routed client is passed in (never resolved here) so remote/clone
 * workspaces keep hitting the workspace-owning server.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { Canvas } from '@plusplusoneplusplus/coc-shared/coc';
import { AUTOSAVE_DELAY_MS, type SaveState } from '../canvas-panel-model';
import { forgetCanvas, readCachedCanvas, rememberCanvas } from '../canvasRecordCache';
import type { CanvasUpdatedEvent } from '../../chat/hooks/useChatSSE';
import { canvasesApi, isRecordConflict, recordErrorStatus } from '../../../api/canvases';

export interface UseCanvasRecordOptions {
    client: CocClient;
    workspaceId: string;
    canvasId: string;
    /** Latest live canvas event from the chat SSE stream (AI edits). */
    liveEvent: CanvasUpdatedEvent | null;
    /** Bumping this forces a reload from the server (used by the pop-out window on focus). */
    reloadNonce?: number;
}

export interface CanvasRecord {
    canvas: Canvas | null;
    /** Always-current canvas, safe to read from timers and async callbacks. */
    canvasRef: React.MutableRefObject<Canvas | null>;
    loading: boolean;
    loadError: string | null;
    draft: string;
    dirty: boolean;
    saveState: SaveState;
    setSaveState: React.Dispatch<React.SetStateAction<SaveState>>;
    remoteUpdatePending: boolean;
    /**
     * Bumped after every successful load. The version/comment kernels key their
     * best-effort refetches off it, so a live-update or conflict reload refreshes
     * them exactly as the original single load path did.
     */
    loadNonce: number;
    /** Re-fetch from the server, discarding any local draft. */
    reload: () => Promise<void>;
    /** Record a user edit: updates the draft, marks it dirty, and arms autosave. */
    editDraft: (next: string) => void;
    /** Adopt a canvas saved elsewhere (interactive views, version restore) as the clean state. */
    adoptSaved: (saved: Canvas) => void;
    /**
     * Write the current draft immediately, skipping the autosave debounce, and
     * report whether the canvas ended up clean. A clean canvas saves nothing and
     * succeeds; a rejected save, a 409, and a draft the user kept typing into
     * while the write was in flight all report `false`, so a caller closing the
     * canvas knows the edits are still unwritten.
     */
    saveNow: () => Promise<boolean>;
}

/** True when the server says the canvas is gone or off-limits, not merely unreachable. */
function isDefinitiveLoadError(err: unknown): boolean {
    const status = recordErrorStatus(err);
    return status === 404 || status === 401 || status === 403;
}

/** A load failure the user can act on: a missing or forbidden canvas says so. */
function canvasLoadErrorMessage(err: unknown): string {
    const status = recordErrorStatus(err);
    if (status === 404) return 'Canvas not found in this workspace';
    if (status === 401 || status === 403) return 'You do not have access to this canvas';
    return 'Failed to load canvas';
}

export function useCanvasRecord({ client, workspaceId, canvasId, liveEvent, reloadNonce }: UseCanvasRecordOptions): CanvasRecord {
    const [canvas, setCanvas] = useState<Canvas | null>(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [draft, setDraft] = useState('');
    const [dirty, setDirty] = useState(false);
    const [saveState, setSaveState] = useState<SaveState>('idle');
    const [remoteUpdatePending, setRemoteUpdatePending] = useState(false);
    const [loadNonce, setLoadNonce] = useState(0);

    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const canvasRef = useRef<Canvas | null>(null);
    canvasRef.current = canvas;
    const dirtyRef = useRef(false);
    dirtyRef.current = dirty;
    const draftRef = useRef('');
    draftRef.current = draft;

    /** Take a server copy as the clean current state. */
    const applyLoaded = useCallback((loaded: Canvas) => {
        setCanvas(loaded);
        setDraft(loaded.content);
        setDirty(false);
        setSaveState('idle');
        setRemoteUpdatePending(false);
        setLoadError(null);
        setLoadNonce(n => n + 1);
    }, []);

    const reload = useCallback(async () => {
        try {
            applyLoaded(await canvasesApi(client).get(workspaceId, canvasId));
        } catch (err) {
            if (isDefinitiveLoadError(err)) forgetCanvas(workspaceId, canvasId);
            setLoadError(canvasLoadErrorMessage(err));
        } finally {
            setLoading(false);
        }
        // `client` is intentionally out of the dep list: it is memoized per
        // workspaceId, and adding it would re-run the load effect on unrelated
        // identity changes.
    }, [workspaceId, canvasId, applyLoaded]);

    // Initial load / canvas switch. A copy this page already loaded paints at
    // once and is re-read in the background; edits typed meanwhile are never
    // overwritten (a newer server revision flags a pending update instead).
    useEffect(() => {
        const cached = readCachedCanvas(workspaceId, canvasId);
        setCanvas(cached);
        setDraft(cached?.content ?? '');
        setDirty(false);
        setLoadError(null);
        if (!cached) {
            setLoading(true);
            void reload();
            return;
        }
        setLoading(false);
        let cancelled = false;
        canvasesApi(client).get(workspaceId, canvasId)
            .then(loaded => {
                if (cancelled) return;
                if (!dirtyRef.current) applyLoaded(loaded);
                else if (loaded.revision > cached.revision) setRemoteUpdatePending(true);
            })
            .catch(err => {
                // Unreachable: keep showing the cached copy. Gone: say so.
                if (cancelled || !isDefinitiveLoadError(err)) return;
                forgetCanvas(workspaceId, canvasId);
                setLoadError(canvasLoadErrorMessage(err));
            });
        return () => { cancelled = true; };
        // See `reload` for why `client` is not a dependency.
    }, [reload]);

    // Every copy the server returned or accepted is what the next open shows first.
    useEffect(() => {
        if (canvas) rememberCanvas(workspaceId, canvas);
    }, [workspaceId, canvas]);

    // Forced reload (pop-out window on focus). Skips the initial mount.
    const reloadNonceRef = useRef(reloadNonce);
    useEffect(() => {
        if (reloadNonce === undefined || reloadNonce === reloadNonceRef.current) return;
        reloadNonceRef.current = reloadNonce;
        if (!dirtyRef.current) void reload();
    }, [reloadNonce, reload]);

    // Live AI updates: refresh in place, or flag a pending update when the
    // user has unsaved local edits so their draft is not clobbered.
    useEffect(() => {
        if (!liveEvent || liveEvent.canvasId !== canvasId) return;
        const current = canvasRef.current;
        if (current && liveEvent.revision <= current.revision) return;
        if (dirtyRef.current) {
            setRemoteUpdatePending(true);
        } else {
            void reload();
        }
    }, [liveEvent, canvasId, reload]);

    // The one write path: revision-checked save of whatever the draft holds
    // right now. Both the autosave timer and an explicit `saveNow` go through
    // it, so a save triggered by a close behaves exactly like the debounced one.
    const writeDraft = useCallback(async (): Promise<boolean> => {
        const current = canvasRef.current;
        if (!current) return false;
        const savedDraft = draftRef.current;
        setSaveState('saving');
        try {
            const saved = await canvasesApi(client).save(
                workspaceId, canvasId, { content: savedDraft, expectedRevision: current.revision },
            );
            setCanvas({ ...saved, content: savedDraft });
            // Keep the dirty mark if the user typed while the save was in flight
            if (draftRef.current !== savedDraft) return false;
            setDirty(false);
            setSaveState('saved');
            return true;
        } catch (err) {
            if (isRecordConflict(err)) {
                setSaveState('conflict');
            } else {
                setSaveState('error');
            }
            return false;
        }
        // `client` is left out of the deps for the same reason `reload` leaves
        // it out: it is memoized per workspaceId.
    }, [workspaceId, canvasId]);

    // Debounced revision-checked autosave of user edits
    useEffect(() => {
        if (!dirty) return;
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => { void writeDraft(); }, AUTOSAVE_DELAY_MS);
        return () => {
            if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        };
    }, [draft, dirty, writeDraft]);

    // Explicit save (the unified panel's unsaved-changes prompt). Cancels the
    // pending debounce first so one edit is never written twice.
    const saveNow = useCallback(async (): Promise<boolean> => {
        if (saveTimerRef.current) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        if (!dirtyRef.current) return true;
        return writeDraft();
    }, [writeDraft]);

    const editDraft = useCallback((next: string) => {
        setDraft(next);
        setDirty(true);
        setSaveState('idle');
    }, []);

    const adoptSaved = useCallback((saved: Canvas) => {
        setCanvas(saved);
        setDraft(saved.content);
        setDirty(false);
        setSaveState('saved');
    }, []);

    return {
        canvas,
        canvasRef,
        loading,
        loadError,
        draft,
        dirty,
        saveState,
        setSaveState,
        remoteUpdatePending,
        loadNonce,
        reload,
        editDraft,
        adoptSaved,
        saveNow,
    };
}
