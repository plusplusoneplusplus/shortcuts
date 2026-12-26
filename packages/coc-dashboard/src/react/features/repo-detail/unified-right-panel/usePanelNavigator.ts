/** The Explorer and Search column: whether it shows, over or beside the tab, how wide it is, and its toggles. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useResizablePanel } from '../../../hooks/ui/useResizablePanel';
import { setWorkspaceDockOpen } from '../WorkspaceDockToggle';
import { UNIFIED_TREE_MIN_WIDTH, isUnifiedTreeVisible, unifiedTreeFits, clampUnifiedTreeWidth, maxUnifiedTreeWidth, useUnifiedPanelTree } from './unifiedPanelTree';
import { cocPageKindOf } from './unifiedPanelAddresses';
import { migrateUnifiedPanelState } from './unifiedPanelStore';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelHostTabs } from './usePanelHostTabs';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelNavigatorOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'hostTabs' | 'dock'>,
    Pick<UnifiedPanelTabsApi, 'active' | 'activeId'>,
    Pick<PanelHostTabs, 'hostActive' | 'setHostActiveId' | 'navigatorRequested' | 'setNavigatorRequested' | 'gitActive' | 'gitExplorerOpen' | 'setGitExplorerOpen'> {
    hostOwnsVisibility: boolean;
    /** The panel's width; a panel that fills the screen is as wide as the screen. */
    width: number;
    fillsScreen: boolean;
}

export function usePanelNavigator({
    workspaceId, hostTabs, dock, active, activeId, hostActive, setHostActiveId, navigatorRequested, setNavigatorRequested,
    gitActive, gitExplorerOpen, setGitExplorerOpen, hostOwnsVisibility, width, fillsScreen,
}: UsePanelNavigatorOptions) {
    const { isOpen, mode } = dock;
    // Panel-level, not per-tab: the navigator width stays put across tab
    // switches, mode switches, a collapse, and a reload.
    const tree = useUnifiedPanelTree(workspaceId);
    const navigatorOpen = gitActive && mode === 'explorer' ? gitExplorerOpen : tree.state.open;

    // Bring an older persisted layout up to the current codec, once per panel scope. It runs in an effect rather than
    // in the store's read because it writes: an `explorer` tab from the previous version restores as "open the tree
    // column" instead of as a tab. Reads already tolerate the old payload, so the first render is correct either way.
    useEffect(() => {
        migrateUnifiedPanelState(workspaceId);
    }, [workspaceId]);
    // Too narrow for Explorer/Search beside the tab: they take the whole panel when asked for.
    const navigatorFillsPanel = !unifiedTreeFits(width, fillsScreen);
    const navigatorCoversPanel = navigatorRequested && navigatorOpen && navigatorFillsPanel;
    const modeColumnVisible = isUnifiedTreeVisible({ ...tree.state, open: navigatorOpen }, width, fillsScreen) || navigatorCoversPanel;
    useEffect(() => {
        if (!navigatorFillsPanel) setNavigatorRequested(false);
    }, [navigatorFillsPanel]);
    // Nothing left to show (no resource tab, no Explorer/Search column): fall back to the first host tab.
    useEffect(() => {
        if (hostOwnsVisibility && hostActive === null && activeId === null && !modeColumnVisible) setHostActiveId(hostTabs?.[0]?.id ?? null);
    }, [hostOwnsVisibility, hostActive, activeId, modeColumnVisible, hostTabs]);
    // The Explorer/Search column lives behind the host tabs, so showing it, from
    // here or from outside (a chat's folder button), leaves the host tab.
    const navigatorKey = navigatorOpen ? mode : null;
    const previousNavigatorKey = useRef(navigatorKey);
    useEffect(() => {
        const previous = previousNavigatorKey.current;
        previousNavigatorKey.current = navigatorKey;
        if (hostOwnsVisibility && navigatorKey !== null && navigatorKey !== previous) setHostActiveId(null);
    }, [hostOwnsVisibility, navigatorKey]);
    // Opens (never toggles) the Explorer navigator. `selectMode` closes the whole panel when its mode is already
    // selected, which is what the To-do tab leaves behind after hiding the tree.
    const showExplorer = useCallback((openForFile = false) => {
        if (!isOpen || mode !== 'explorer') dock.selectMode('explorer');
        setWorkspaceDockOpen(workspaceId, true);
        const returningToGit = cocPageKindOf(active?.browserUrl) === 'git';
        if (returningToGit) setGitExplorerOpen(true);
        if (!returningToGit || openForFile) tree.setOpen(true);
        setNavigatorRequested(navigatorFillsPanel);
        setHostActiveId(null);
    }, [dock, isOpen, mode, tree, active?.browserUrl, navigatorFillsPanel, workspaceId]);

    // The column's drag.
    const treeResize = useResizablePanel({
        initialWidth: tree.state.width,
        minWidth: UNIFIED_TREE_MIN_WIDTH,
        maxWidth: maxUnifiedTreeWidth(width),
        direction: 'right',
    });
    const treeDragged = useRef(false);
    useEffect(() => {
        if (treeResize.isDragging) {
            treeDragged.current = true;
            return;
        }
        if (!treeDragged.current) return;
        treeDragged.current = false;
        tree.setWidth(treeResize.width);
    }, [treeResize.isDragging, treeResize.width, tree]);

    // What the column actually renders at: the live drag width, clamped against the panel's current width so the
    // active view keeps its minimum.
    const treeWidth = clampUnifiedTreeWidth(treeResize.width, width);
    // A collapsed panel mounts no navigator yet: its tree reads and file watch
    // start when the panel first opens, then stay for the page's lifetime.
    const [mountedModes, setMountedModes] = useState<ReadonlySet<typeof mode>>(() => new Set(isOpen ? [mode] : []));
    useEffect(() => {
        if (!isOpen) return;
        setMountedModes(prev => (prev.has(mode) ? prev : new Set(prev).add(mode)));
    }, [isOpen, mode]);

    const toggleNavigator = useCallback((next: typeof mode) => {
        if (modeColumnVisible && mode === next) {
            if (gitActive && next === 'explorer') setGitExplorerOpen(false);
            else tree.setOpen(false);
            return;
        }
        if (next === 'explorer') {
            showExplorer();
            return;
        }
        if (mode !== next) dock.selectMode(next);
        tree.setOpen(true);
        setNavigatorRequested(navigatorFillsPanel);
    }, [dock, mode, modeColumnVisible, navigatorFillsPanel, tree, gitActive, showExplorer]);

    return {
        tree, navigatorOpen, navigatorCoversPanel, modeColumnVisible, mountedModes, treeResize, treeWidth, showExplorer, toggleNavigator,
    };
}

export type PanelNavigator = ReturnType<typeof usePanelNavigator>;
