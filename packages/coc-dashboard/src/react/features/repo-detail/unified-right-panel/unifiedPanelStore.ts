/**
 * unifiedPanelStore — the persistence and cross-tree plumbing under the unified
 * right panel's tab model.
 *
 * `unifiedPanelTabsModel` owns the rules; this module owns the storage. One
 * localStorage entry per workspace holds the whole `UnifiedPanelState` (every
 * chat's set, the workspace set, and the per-scope selection), served through
 * `useSyncExternalStore` so that every component reading the same workspace —
 * the strip, the panel body, and whatever entry point opens a resource from far
 * outside the panel's subtree — sees one shared value.
 *
 * The cross-tree part is not incidental. Chat source links, canvas events, and
 * the Explorer all open tabs from subtrees that are nowhere near the panel, so
 * the state cannot live in a `useState` inside the panel; it has to be a store
 * they can all write to. This is the same pattern `explorerStateStore` and
 * `useDockOpen` already use.
 *
 * Snapshots are cached by their raw string so `getSnapshot` returns a
 * referentially stable value while the stored text is unchanged — returning a
 * fresh object per call makes `useSyncExternalStore` re-render forever.
 */

import { useCallback, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import {
    EMPTY_UNIFIED_PANEL,
    parseUnifiedPanelState,
    restoreUnifiedPanelState,
    serializeUnifiedPanelState,
    unifiedPanelStorageKey,
    type UnifiedPanelState,
    type UnifiedPanelTab,
    closeTab,
} from './unifiedPanelTabsModel';
import { readUnifiedTreeState, writeUnifiedTreeState } from './unifiedPanelTree';
import { clearUnifiedPanelNavigationHistory } from './unifiedPanelNavigationStore';
import { clearPasteSnapshots, prunePasteSnapshots } from './unifiedPasteTabs';
import { removeBrowserWebview } from './browserWebviewLayerStore';
import { HTML_PAGE_VIEW_PREFIX } from '../../../shared/file-path/html-page-bridge';
import { isExplorerPathAffected } from '../explorer/explorerDirtyStore';

const listeners = new Map<string, Set<() => void>>();

/** Last (raw string → parsed state) per key, for referential stability. */
const snapshotCache = new Map<string, { raw: string; value: UnifiedPanelState }>();
const panelScopes = new Map<string, string>();

function subscribe(storageKey: string, listener: () => void): () => void {
    let set = listeners.get(storageKey);
    if (!set) {
        set = new Set();
        listeners.set(storageKey, set);
    }
    set.add(listener);
    return () => {
        set!.delete(listener);
        if (set!.size === 0) listeners.delete(storageKey);
    };
}

/**
 * Read the persisted state for a workspace. Unreadable storage (disabled,
 * quota-blocked, private mode) degrades to the empty panel rather than
 * throwing — the panel is a layout, not data the user would lose.
 */
export function readUnifiedPanelState(workspaceId: string): UnifiedPanelState {
    const storageKey = unifiedPanelStorageKey(workspaceId);
    panelScopes.set(storageKey, workspaceId);
    let raw: string | null = null;
    try {
        raw = localStorage.getItem(storageKey);
    } catch {
        raw = null;
    }
    if (raw == null) return EMPTY_UNIFIED_PANEL;
    const cached = snapshotCache.get(storageKey);
    if (cached && cached.raw === raw) return cached.value;
    const value = parseUnifiedPanelState(raw);
    snapshotCache.set(storageKey, { raw, value });
    return value;
}

/** Persist a workspace's state and wake every subscriber on that key. */
export function writeUnifiedPanelState(workspaceId: string, next: UnifiedPanelState): void {
    const storageKey = unifiedPanelStorageKey(workspaceId);
    panelScopes.set(storageKey, workspaceId);
    writeState(storageKey, next);
}

/** Find a live URL tab's existing panel without inferring owner scope from the selected repo. */
export function findBrowserPanelView(viewId: string, workspaceId: string, routingRef: string): { scope: string; tab: UnifiedPanelTab } | undefined {
    for (const [key, snapshot] of snapshotCache) {
        const tab = snapshot.value.workspaceTabs.find(tab => tab.kind === 'browser' && tab.resourceId === viewId
            && tab.ownerWorkspaceId === workspaceId && (tab.ownerRoutingRef || workspaceId) === routingRef);
        const scope = panelScopes.get(key);
        if (tab && scope) return { scope, tab };
    }
    return undefined;
}

function writeState(storageKey: string, next: UnifiedPanelState): void {
    prunePasteSnapshots(storageKey, next);
    const raw = serializeUnifiedPanelState(next);
    try {
        localStorage.setItem(storageKey, raw);
    } catch {
        /* ignore quota / disabled storage */
    }
    // Prime the cache with the exact reference just written, so the next
    // getSnapshot hands back `next` without a reparse — and so a no-op model
    // operation keeps returning the identical reference.
    snapshotCache.set(storageKey, { raw, value: next });
    listeners.get(storageKey)?.forEach(listener => listener());
}

/** Native cleanup can close browser tabs in workspaces whose panels are unmounted. */
export function closeBrowserPanelView(viewId: string): void {
    removeBrowserWebview(viewId);
    for (const [storageKey, snapshot] of [...snapshotCache]) {
        const tab = snapshot.value.workspaceTabs.find(tab => tab.kind === 'browser'
            ? tab.resourceId === viewId
            : tab.kind === 'html-page' && tab.htmlPageId && HTML_PAGE_VIEW_PREFIX + tab.htmlPageId === viewId);
        if (tab) writeState(storageKey, closeTab(snapshot.value, tab.id));
    }

}

export function closeDeletedExplorerTabs(owner: string, path: string): void {
    for (const scope of new Set(panelScopes.values())) {
        let state = readUnifiedPanelState(scope);
        const affected = [...state.workspaceTabs, ...Object.values(state.chatTabs).flat()]
            .filter(tab => tab.kind === 'file'
                && (tab.ownerRoutingRef ?? tab.ownerWorkspaceId) === owner
                && isExplorerPathAffected(tab.resourceId, path));
        if (!affected.length) continue;
        for (const tab of affected) state = closeTab(state, tab.id);
        writeUnifiedPanelState(scope, state);
    }
}

/**
 * Close a scope's file tabs that `owner` serves and `keep` rejects (by the
 * file's path within the owner). Used to drop tabs a host no longer lets the
 * panel open, such as files from a project's own settings folder.
 */
export function closeOwnerFileTabs(scope: string, owner: string, keep: (path: string) => boolean = () => false): void {
    let state = readUnifiedPanelState(scope);
    const stale = [...state.workspaceTabs, ...Object.values(state.chatTabs).flat()]
        .filter(tab => tab.kind === 'file' && (tab.ownerRoutingRef ?? tab.ownerWorkspaceId) === owner && !keep(tab.resourceId));
    if (!stale.length) return;
    for (const tab of stale) state = closeTab(state, tab.id);
    writeUnifiedPanelState(scope, state);
}

/**
 * Bring a workspace's persisted entry up to the current codec version, once.
 *
 * Reading is already migration-tolerant — an older payload restores through the
 * same parse — so this exists for the two things a pure read cannot do: rewrite
 * the entry so the old shape stops being re-migrated on every load, and open the
 * tree column for a user whose payload held an `explorer` tab, since that tab's
 * replacement is the column rather than another tab. It also drops the retired
 * `:groups` entry (tab group folds and order).
 *
 * Call it from an effect, never from a `getSnapshot`: it writes, and writing
 * during a render-phase read would notify subscribers mid-render. It is a no-op
 * on an entry that is already current, so calling it on every mount is fine.
 */
export function migrateUnifiedPanelState(workspaceId: string): void {
    const storageKey = unifiedPanelStorageKey(workspaceId);
    let raw: string | null = null;
    try {
        // The strip no longer has foldable, movable tab groups.
        localStorage.removeItem(storageKey.replace(/:tabs$/, ':groups'));
        raw = localStorage.getItem(storageKey);
    } catch {
        return;
    }
    if (raw == null) return;
    const restored = restoreUnifiedPanelState(raw);
    if (!restored.migrated) return;
    if (restored.openTree) {
        const tree = readUnifiedTreeState(workspaceId);
        if (!tree.open) writeUnifiedTreeState(workspaceId, { ...tree, open: true });
    }
    writeUnifiedPanelState(workspaceId, restored.state);
}

/**
 * The raw `[state, setState]` pair for one workspace's panel layout, shared by
 * every consumer of that workspace. The setter takes a value or an updater,
 * exactly like `useState`; updaters read the freshest persisted value at call
 * time, so two opens fired in the same tick compose instead of clobbering.
 *
 * Most callers want the operation-shaped `useUnifiedPanelTabs` wrapper rather
 * than driving `UnifiedPanelState` by hand.
 */
export function useUnifiedPanelState(
    workspaceId: string,
): [UnifiedPanelState, Dispatch<SetStateAction<UnifiedPanelState>>] {
    const storageKey = unifiedPanelStorageKey(workspaceId);
    const state = useSyncExternalStore(
        useCallback(listener => subscribe(storageKey, listener), [storageKey]),
        useCallback(() => readUnifiedPanelState(workspaceId), [workspaceId]),
        // Server render has no localStorage: start empty and hydrate on mount.
        () => EMPTY_UNIFIED_PANEL,
    );
    const setState = useCallback<Dispatch<SetStateAction<UnifiedPanelState>>>(action => {
        const current = readUnifiedPanelState(workspaceId);
        const next = typeof action === 'function'
            ? (action as (prev: UnifiedPanelState) => UnifiedPanelState)(current)
            : action;
        // The model returns the same reference for a no-op; skip the write and
        // the notify so a redundant open does not re-render every consumer.
        if (next === current) return;
        writeUnifiedPanelState(workspaceId, next);
    }, [workspaceId]);
    return [state, setState];
}

/**
 * Drop a workspace's persisted layout — or every workspace's with no argument
 * (used to isolate tests). Subscribers re-render against the empty panel.
 */
export function clearUnifiedPanelState(workspaceId?: string): void {
    clearUnifiedPanelNavigationHistory(workspaceId);
    clearPasteSnapshots(workspaceId);
    const keys = workspaceId === undefined
        ? [...snapshotCache.keys(), ...listeners.keys()]
        : [unifiedPanelStorageKey(workspaceId)];
    for (const key of new Set(keys)) {
        try {
            localStorage.removeItem(key);
        } catch {
            /* ignore */
        }
        snapshotCache.delete(key);
        panelScopes.delete(key);
        listeners.get(key)?.forEach(listener => listener());
    }
}
