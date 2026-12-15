/**
 * useMyWorkTasks — the data layer behind the My Work Today tab.
 *
 * Owns the fetch, the mutations (toggle, inline edit, snooze, quick-add,
 * archive) and the shared error/busy state, so the tab itself is left with
 * rendering only.
 *
 * Line mutations are optimistic: apply locally, PATCH, then refetch so the
 * id/line map stays in sync (ids are within-snapshot addressing tokens derived
 * from the line's content, so an edit or a due-date bump changes the item's id
 * and any write must be followed by a refetch). A failed PATCH rolls the local
 * change back and surfaces an inline error above the still-visible list.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { clone } from '@bufbuild/protobuf';
import { WorkItemSchema, WorkItemStatus, type WorkItem } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { archiveDoneMyWorkItems, createMyWorkItem, isDone, listMyWorkItems, updateMyWorkItem } from './myWorkItems';

type MyWorkTasks = { actionItems: WorkItem[]; followUps: WorkItem[] };
type MyWorkPatch = { done?: boolean; title?: string; due?: string | null };
/** The fields an optimistic update may change. */
type LocalPatch = Partial<Pick<WorkItem, 'status' | 'title' | 'due'>>;
const doneStatus = (done: boolean) => (done ? WorkItemStatus.DONE : WorkItemStatus.CREATED);

export interface UseMyWorkTasksResult {
    tasks: MyWorkTasks | null;
    actionItems: WorkItem[];
    followUps: WorkItem[];
    /** True only during the very first fetch, before any snapshot exists. */
    firstLoad: boolean;
    /** True once loaded and both lists are empty. */
    isEmpty: boolean;
    error: string | null;
    /** True while a mutation (edit, snooze, quick-add or archive) is in flight. */
    busy: boolean;
    doneCount: number;
    totalCount: number;
    load: () => Promise<void>;
    toggle: (task: WorkItem) => Promise<void>;
    /** Rewrites an item's display text; resolves true when the write succeeded. */
    editText: (task: WorkItem, text: string) => Promise<boolean>;
    /** Bumps an item's `@due(…)` to an ISO date, or clears it with null. */
    snooze: (task: WorkItem, due: string | null) => Promise<boolean>;
    /** Adds an action item; resolves true when the write succeeded. */
    addActionItem: (text: string) => Promise<boolean>;
    clearCompleted: () => Promise<void>;
}

/**
 * @param active True while the owning tab is visible; drives the initial fetch.
 */
export function useMyWorkTasks(active: boolean): UseMyWorkTasksResult {
    const [tasks, setTasks] = useState<MyWorkTasks | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    // Guard against a fetch resolving after the component unmounts.
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const result = await listMyWorkItems();
            if (mounted.current) setTasks(result);
        } catch (err) {
            if (mounted.current) setError(getSpaCocClientErrorMessage(err, 'Failed to load tasks'));
        } finally {
            if (mounted.current) setLoading(false);
        }
    }, []);

    // Refetch every time the tab becomes active, not just the first time.
    // The notes behind this view are written by other things — a background
    // sync, a scheduled sweep, the user editing the markdown on the Notes tab —
    // so a snapshot taken on first activation is stale by the time you come
    // back to it, and there is no signal that would tell you so.
    //
    // The guard is a "did we already load for *this* activation" latch rather
    // than a once-ever one: it arms on deactivation and disarms on the fetch.
    // The effect's deps are `active` (a boolean) and `load` (a `useCallback`
    // with an empty dep list, so a stable identity), and the effect sets no
    // state that either depends on — nothing here can re-trigger itself.
    //
    // `active` defaults true at the call site so the tab also works when
    // rendered standalone (tests, future embeddings).
    const loadedForActivation = useRef(false);
    useEffect(() => {
        if (!active) {
            loadedForActivation.current = false;
            return;
        }
        if (loadedForActivation.current) return;
        loadedForActivation.current = true;
        void load();
    }, [active, load]);

    /** Apply a partial update to whichever list holds `id` — the optimistic step. */
    const applyLocal = useCallback((id: string, next: LocalPatch) => {
        const patch = (t: WorkItem) => (t.id === id ? Object.assign(clone(WorkItemSchema, t), next) : t);
        setTasks(prev => prev && {
            actionItems: prev.actionItems.map(patch),
            followUps: prev.followUps.map(patch),
        });
    }, []);

    const toggle = useCallback(async (task: WorkItem) => {
        const nextDone = !isDone(task);
        // Optimistic flip on whichever list the task lives in.
        applyLocal(task.id, { status: doneStatus(nextDone) });
        try {
            await updateMyWorkItem(task.id, { done: nextDone });
            // Refetch: toggling can change ids and (for follow-ups) grouping.
            await load();
        } catch (err) {
            // Roll the optimistic flip back and surface the failure inline.
            applyLocal(task.id, { status: task.status });
            if (mounted.current) setError(getSpaCocClientErrorMessage(err, 'Failed to update task'));
        }
    }, [applyLocal, load]);

    /**
     * Shared body for the line-rewriting mutations (edit, snooze): optimistic
     * apply → PATCH → refetch, rolling `revert` back on failure. These take the
     * `busy` guard, so only one is ever in flight; the refetch is mandatory,
     * because rewriting a line changes the item's id.
     */
    const patchLine = useCallback(async (
        task: WorkItem,
        patch: MyWorkPatch,
        optimistic: LocalPatch,
        revert: LocalPatch,
        fallbackError: string,
    ): Promise<boolean> => {
        if (busy) return false;
        setBusy(true);
        setError(null);
        applyLocal(task.id, optimistic);
        try {
            await updateMyWorkItem(task.id, patch);
            await load();
            return true;
        } catch (err) {
            applyLocal(task.id, revert);
            if (mounted.current) setError(getSpaCocClientErrorMessage(err, fallbackError));
            return false;
        } finally {
            if (mounted.current) setBusy(false);
        }
    }, [applyLocal, busy, load]);

    // Items arrive worded by whoever wrote the source thread; rewriting one into
    // your own next action is the difference between a reminder and a task. Only
    // the display text is sent — the server re-attaches the line's metadata.
    const editText = useCallback(async (task: WorkItem, text: string): Promise<boolean> => {
        const next = text.trim();
        if (!next || next === task.title) return false; // nothing to write
        return patchLine(task, { title: next }, { title: next }, { title: task.title }, 'Failed to update task');
    }, [patchLine]);

    const snooze = useCallback(async (task: WorkItem, due: string | null): Promise<boolean> =>
        patchLine(task, { due }, { due: due ?? '' }, { due: task.due }, 'Failed to snooze task'),
    [patchLine]);

    const addActionItem = useCallback(async (text: string): Promise<boolean> => {
        if (!text || busy) return false; // empty quick-add is a no-op
        setBusy(true);
        setError(null);
        try {
            await createMyWorkItem(text);
            await load();
            return true;
        } catch (err) {
            if (mounted.current) setError(getSpaCocClientErrorMessage(err, 'Failed to add task'));
            return false;
        } finally {
            if (mounted.current) setBusy(false);
        }
    }, [busy, load]);

    const actionItems = tasks?.actionItems ?? [];
    const followUps = tasks?.followUps ?? [];
    const doneCount = actionItems.filter(isDone).length;
    const totalCount = actionItems.length;

    // Archive every checked action item under `## Archive`, then refetch. Shares
    // the `busy` guard with quick-add so only one mutation runs at a time, and it
    // never optimistically mutates the list (ids reflow after the write). Mirrors
    // `addActionItem()`: set busy → clear error → mutate → refetch → finally.
    const clearCompleted = useCallback(async () => {
        if (busy || doneCount === 0) return; // nothing checked, or a mutation already in flight
        setBusy(true);
        setError(null);
        try {
            await archiveDoneMyWorkItems();
            await load();
        } catch (err) {
            if (mounted.current) setError(getSpaCocClientErrorMessage(err, 'Failed to archive completed items'));
        } finally {
            if (mounted.current) setBusy(false);
        }
    }, [busy, doneCount, load]);

    return {
        tasks,
        actionItems,
        followUps,
        // Once tasks have loaded we keep the lists mounted — a mutation error
        // shows as an inline banner above them, not by blanking the view (so an
        // optimistic rollback stays visible). The full loading state is only the
        // first fetch.
        firstLoad: loading && !tasks,
        isEmpty: !!tasks && actionItems.length === 0 && followUps.length === 0,
        error,
        busy,
        doneCount,
        totalCount,
        load,
        toggle,
        editText,
        snooze,
        addActionItem,
        clearCompleted,
    };
}
