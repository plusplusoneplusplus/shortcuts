/**
 * useFileNavigationHistory — the panel's file location history (Back/Forward).
 *
 * Records where each file tab's editor was when the user leaves it, and
 * restores a replayed entry once its editor mounts. History persists per
 * panel scope; a scope change starts from that scope's stored history.
 */

import { useCallback, useEffect, useRef } from 'react';
import type {
    EditorNavigationController,
    EditorNavigationReason,
    EditorNavigationSnapshot,
} from '../../../shared/file-viewer/MonacoFileEditor';
import {
    finishNavigationReplay,
    navigationFileOf,
    recordNavigationLocation,
    type NavigationDirection,
    type UnifiedPanelNavigationFile,
    type UnifiedPanelNavigationLocation,
} from './unifiedPanelNavigationHistory';
import {
    readUnifiedPanelNavigationHistory,
    writeUnifiedPanelNavigationHistory,
} from './unifiedPanelNavigationStore';
import type { UnifiedPanelTab } from './unifiedPanelTabsModel';

export type PendingNavigationReplay = UnifiedPanelNavigationLocation & {
    direction: NavigationDirection;
    reopened: boolean;
};

export function useFileNavigationHistory(
    workspaceId: string,
    tabs: readonly UnifiedPanelTab[],
    activeId: string | null,
    activeKind: UnifiedPanelTab['kind'] | undefined,
) {
    const navigationHistoryRef = useRef(readUnifiedPanelNavigationHistory(workspaceId));
    const navigationControllers = useRef(new Map<string, EditorNavigationController>());
    // Every file tab seen in this scope, closed ones included, so a location
    // recorded as its tab closes still carries what reopening it needs.
    const navigationFiles = useRef(new Map<string, UnifiedPanelNavigationFile>());
    const pendingNavigationReason = useRef<{ tabId: string; reason: EditorNavigationReason } | null>(null);
    // The entry a Back/Forward is bringing up, until its editor restores it.
    // `reopened` marks a tab the replay itself opened, so a missing file's
    // tab is closed again when the entry is skipped.
    const pendingReplay = useRef<PendingNavigationReplay | null>(null);
    const navigationScope = useRef(workspaceId);
    if (navigationScope.current !== workspaceId) {
        navigationScope.current = workspaceId;
        navigationHistoryRef.current = readUnifiedPanelNavigationHistory(workspaceId);
        navigationControllers.current.clear();
        navigationFiles.current.clear();
        pendingNavigationReason.current = null;
        pendingReplay.current = null;
    }
    const activeIdRef = useRef(activeId);
    activeIdRef.current = activeId;
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    for (const tab of tabs) {
        if (tab.kind === 'file') navigationFiles.current.set(tab.id, navigationFileOf(tab));
    }
    const setNavigationHistory = useCallback((history: typeof navigationHistoryRef.current) => {
        navigationHistoryRef.current = history;
        writeUnifiedPanelNavigationHistory(workspaceId, history);
    }, [workspaceId]);

    const recordFileLocation = useCallback((
        tabId: string,
        snapshot: EditorNavigationSnapshot,
        reason: EditorNavigationReason,
    ) => {
        const file = navigationFiles.current.get(tabId);
        if (!file) return;
        setNavigationHistory(recordNavigationLocation(
            navigationHistoryRef.current,
            { scopeWorkspaceId: workspaceId, tabId, file, ...snapshot },
            reason,
        ));
    }, [setNavigationHistory, workspaceId]);

    const captureActiveFileLocation = useCallback((reason: EditorNavigationReason) => {
        const id = activeIdRef.current;
        if (id === null || tabsRef.current.find(tab => tab.id === id)?.kind !== 'file') return;
        const snapshot = navigationControllers.current.get(id)?.capture();
        if (snapshot) recordFileLocation(id, snapshot, reason);
    }, [recordFileLocation]);

    const prepareFileNavigation = useCallback((tabId: string, reason: EditorNavigationReason) => {
        captureActiveFileLocation(reason);
        pendingNavigationReason.current = { tabId, reason };
    }, [captureActiveFileLocation]);

    const restoreNavigationLocation = useCallback((
        location: UnifiedPanelNavigationLocation,
        controller: EditorNavigationController,
    ) => {
        controller.restore({ selection: location.selection });
        pendingReplay.current = null;
        setNavigationHistory(finishNavigationReplay(navigationHistoryRef.current));
    }, [setNavigationHistory]);

    const handleFileNavigationMount = useCallback((
        tabId: string,
        controller: EditorNavigationController | null,
    ) => {
        if (controller === null) {
            navigationControllers.current.delete(tabId);
            return;
        }
        navigationControllers.current.set(tabId, controller);
        const replay = pendingReplay.current;
        if (replay?.tabId === tabId) restoreNavigationLocation(replay, controller);
    }, [restoreNavigationLocation]);

    const handleFileNavigationLocation = useCallback((
        tabId: string,
        snapshot: EditorNavigationSnapshot,
        reason: EditorNavigationReason,
    ) => {
        if (activeIdRef.current !== tabId) return;
        const pending = pendingNavigationReason.current;
        const effectiveReason = pending?.tabId === tabId ? pending.reason : reason;
        if (pending?.tabId === tabId) pendingNavigationReason.current = null;
        recordFileLocation(tabId, snapshot, effectiveReason);
    }, [recordFileLocation]);

    const previousActiveId = useRef(activeId);
    useEffect(() => {
        const previous = previousActiveId.current;
        previousActiveId.current = activeId;
        if (previous === activeId) return;

        if (previous !== null && tabsRef.current.find(tab => tab.id === previous)?.kind === 'file') {
            const source = navigationControllers.current.get(previous)?.capture();
            if (source) recordFileLocation(previous, source, 'navigation');
        }
        if (activeId !== null && activeKind === 'file') {
            const destination = navigationControllers.current.get(activeId)?.capture();
            if (destination) handleFileNavigationLocation(activeId, destination, 'navigation');
        }
    }, [activeKind, activeId, handleFileNavigationLocation, recordFileLocation]);

    useEffect(() => {
        const replay = pendingReplay.current;
        if (replay === null || replay.tabId !== activeId) return;
        const controller = navigationControllers.current.get(replay.tabId);
        if (controller) restoreNavigationLocation(replay, controller);
    }, [activeId, restoreNavigationLocation]);

    return {
        navigationHistoryRef,
        navigationControllers,
        pendingNavigationReason,
        pendingReplay,
        activeIdRef,
        tabsRef,
        setNavigationHistory,
        recordFileLocation,
        captureActiveFileLocation,
        prepareFileNavigation,
        restoreNavigationLocation,
        handleFileNavigationMount,
        handleFileNavigationLocation,
    };
}
