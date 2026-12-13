/**
 * The Explorer toggle for a workspace's right panel: open when the panel shows
 * and its Explorer tree is open. Opening is a reveal, so a host that owns the
 * panel (the Projects view) shows it.
 */

import { useCallback } from 'react';
import { setWorkspaceDockOpen, useWorkspaceDockToggle } from '../WorkspaceDockToggle';
import { useUnifiedPanelTree } from './unifiedPanelTree';

export function usePanelExplorerToggle(workspaceId: string): { open: boolean; toggle: () => void } {
    const dock = useWorkspaceDockToggle(workspaceId);
    const tree = useUnifiedPanelTree(workspaceId);
    const open = dock.isOpen && dock.mode === 'explorer' && tree.state.open;
    const toggle = useCallback(() => {
        if (open) {
            tree.setOpen(false);
            return;
        }
        if (!dock.isOpen || dock.mode !== 'explorer') dock.selectMode('explorer');
        tree.setOpen(true);
        setWorkspaceDockOpen(workspaceId, true);
    }, [open, dock, tree, workspaceId]);
    return { open, toggle };
}
