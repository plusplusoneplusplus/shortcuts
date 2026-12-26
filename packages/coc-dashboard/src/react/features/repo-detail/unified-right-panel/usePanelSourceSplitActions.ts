/** What a user does with the source split: open a file beside another, move between panes, close one, resize. */

import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { SOURCE_SPLIT_DIVIDER_WIDTH, canSplitTab, clampSourceSplitRatio, otherSourceSplitPane, sourceSplitForDrop, writeSourceSplit, type SourceSplitPane } from './unifiedPanelSourceSplit';
import type { useFileNavigationHistory } from './useFileNavigationHistory';
import type { PanelSourceSplit } from './usePanelSourceSplit';

interface UsePanelSourceSplitActionsOptions extends
    Pick<PanelSourceSplit, 'splitKeyRef' | 'splitRef' | 'viewsRef'>,
    Pick<ReturnType<typeof useFileNavigationHistory>, 'tabsRef' | 'activeIdRef'> {
    activateWithNavigation: (tabId: string) => void;
}

export function usePanelSourceSplitActions({
    splitKeyRef, splitRef, viewsRef, tabsRef, activeIdRef, activateWithNavigation,
}: UsePanelSourceSplitActionsOptions) {
    const openToSide = useCallback((tabId: string) => {
        const tab = tabsRef.current.find(candidate => candidate.id === tabId);
        if (!canSplitTab(tab)) return;
        const current = tabsRef.current.find(candidate => candidate.id === activeIdRef.current) ?? null;
        writeSourceSplit(splitKeyRef.current, sourceSplitForDrop(splitRef.current, current, tab));
        activateWithNavigation(tabId);
    }, [activateWithNavigation]);

    const focusSourcePane = useCallback((pane: SourceSplitPane) => {
        const current = splitRef.current;
        if (current === null || current.focus === pane) return;
        writeSourceSplit(splitKeyRef.current, { ...current, focus: pane });
        activateWithNavigation(current[pane]);
    }, [activateWithNavigation]);

    // Closing a pane ends the split only; both files stay ordinary tabs.
    const closeSourcePane = useCallback((pane: SourceSplitPane) => {
        const current = splitRef.current;
        if (current === null) return;
        writeSourceSplit(splitKeyRef.current, null);
        activateWithNavigation(current[otherSourceSplitPane(pane)]);
    }, [activateWithNavigation]);

    const setSourceSplitRatio = useCallback((ratio: number) => {
        const current = splitRef.current;
        if (current === null) return;
        const next = clampSourceSplitRatio(ratio, viewsRef.current?.clientWidth ?? 0);
        if (next !== current.ratio) writeSourceSplit(splitKeyRef.current, { ...current, ratio: next });
    }, []);
    const splitResizeCleanup = useRef<(() => void) | null>(null);
    useEffect(() => () => splitResizeCleanup.current?.(), []);
    const startSourceSplitResize = useCallback((event: ReactMouseEvent) => {
        const container = viewsRef.current;
        if (event.button !== 0 || !container) return;
        event.preventDefault();
        splitResizeCleanup.current?.();
        const onMove = (move: MouseEvent) => {
            const rect = container.getBoundingClientRect();
            const paneArea = rect.width - SOURCE_SPLIT_DIVIDER_WIDTH;
            if (paneArea > 0) setSourceSplitRatio((move.clientX - rect.left - SOURCE_SPLIT_DIVIDER_WIDTH / 2) / paneArea);
        };
        const stop = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', stop);
            splitResizeCleanup.current = null;
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', stop);
        splitResizeCleanup.current = stop;
    }, [setSourceSplitRatio]);

    return { openToSide, focusSourcePane, closeSourcePane, setSourceSplitRatio, startSourceSplitResize };
}
