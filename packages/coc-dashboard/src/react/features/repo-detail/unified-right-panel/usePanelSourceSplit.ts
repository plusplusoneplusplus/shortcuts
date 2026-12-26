/** The two-pane source split: which files it shows, how wide each pane is, and the tab drag that starts it. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useContainerWidth } from '../../chat/hooks/useContainerWidth';
import type { EditorModelMountContext } from '../../../shared/file-viewer/MonacoFileEditor';
import { SOURCE_SPLIT_DIVIDER_WIDTH, canSplitTab, clampSourceSplitRatio, isSourceSplitWide, otherSourceSplitPane, reconcileSourceSplit, sourceSplitScopeKey, useSourceSplit, writeSourceSplit, type SourceSplitPane } from './unifiedPanelSourceSplit';
import type { UnifiedPanelTab } from './unifiedPanelTabsModel';
import type { Dispatch, SetStateAction } from 'react';

interface UsePanelSourceSplitOptions {
    workspaceId: string;
    chatId: string | null;
    tabs: readonly UnifiedPanelTab[];
    active: UnifiedPanelTab | null;
    isOpen: boolean;
    promote: (id: string) => void;
    setMountedIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
}

export function usePanelSourceSplit({ workspaceId, chatId, tabs, active, isOpen, promote, setMountedIds }: UsePanelSourceSplitOptions) {
    // The two-pane source split. It names tab ids only; the views below stay keyed by tab, so entering, resizing or
    // leaving the split never remounts a buffer. Session-only and scoped by panel storage scope plus chat.
    const splitKey = sourceSplitScopeKey(workspaceId, chatId);
    const splitKeyRef = useRef(splitKey);
    splitKeyRef.current = splitKey;
    const storedSplit = useSourceSplit(splitKey);
    const split = reconcileSourceSplit(storedSplit, tabs, active);
    const splitRef = useRef(split);
    splitRef.current = split;
    useEffect(() => {
        if (split !== storedSplit) writeSourceSplit(splitKey, split);
    }, [split, storedSplit, splitKey]);
    const viewsRef = useRef<HTMLDivElement | null>(null);
    const { width: viewsWidth } = useContainerWidth(viewsRef, { throttleMs: 0 });
    // Narrower than two minimum panes: only the focused pane (the active tab)
    // shows, and the remembered split returns once there is room again.
    const splitShown = split !== null && active?.id === split[split.focus] && isSourceSplitWide(viewsWidth);
    const splitRatio = split === null ? 0.5 : clampSourceSplitRatio(split.ratio, viewsWidth);
    const splitPaneOf = (tabId: string): SourceSplitPane | null => {
        if (!splitShown || split === null) return null;
        if (tabId === split.left) return 'left';
        return tabId === split.right ? 'right' : null;
    };
    const splitLeftBasis = `calc((100% - ${SOURCE_SPLIT_DIVIDER_WIDTH}px) * ${splitRatio})`;
    const splitLeftId = split?.left;
    const splitRightId = split?.right;
    useEffect(() => {
        if (!splitShown || !isOpen || !splitLeftId || !splitRightId) return;
        setMountedIds(prev => (prev.has(splitLeftId) && prev.has(splitRightId)
            ? prev
            : new Set(prev).add(splitLeftId).add(splitRightId)));
    }, [splitShown, isOpen, splitLeftId, splitRightId]);
    // A tree click replaces the preview slot; the pane the user is not working
    // in must never be the tab that disappears under it.
    const unfocusedSplitId = split === null ? null : split[otherSourceSplitPane(split.focus)];
    useEffect(() => {
        if (unfocusedSplitId !== null && tabs.some(tab => tab.id === unfocusedSplitId && tab.preview)) {
            promote(unfocusedSplitId);
        }
    }, [unfocusedSplitId, tabs, promote]);
    // Each file tab's live text model, so the second pane of a file shown on both sides attaches to the same buffer.
    const [sourceModels, setSourceModels] = useState<ReadonlyMap<string, EditorModelMountContext>>(() => new Map());
    const handleSourceModelChange = useCallback((tabId: string, context: EditorModelMountContext | null) => {
        setSourceModels(prev => {
            if ((prev.get(tabId) ?? null) === context) return prev;
            const next = new Map(prev);
            if (context) next.set(tabId, context);
            else next.delete(tabId);
            return next;
        });
    }, []);
    const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
    const [splitDropHover, setSplitDropHover] = useState(false);
    const splitDropAvailable = canSplitTab(tabs.find(tab => tab.id === draggedTabId));
    const handleTabDragChange = useCallback((tabId: string | null) => {
        setDraggedTabId(tabId);
        setSplitDropHover(false);
    }, []);

    return {
        splitKeyRef, split, splitRef, splitShown, splitRatio, splitPaneOf, splitLeftBasis, viewsRef,
        sourceModels, handleSourceModelChange,
        draggedTabId, setDraggedTabId, splitDropHover, setSplitDropHover, splitDropAvailable, handleTabDragChange,
    };
}

export type PanelSourceSplit = ReturnType<typeof usePanelSourceSplit>;
