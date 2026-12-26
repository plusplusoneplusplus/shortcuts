/** Showing a file or folder in the Explorer when something outside the tree asks for it. */

import { useEffect, useState } from 'react';
import { OPEN_PANEL_DIRECTORY_EVENT, SHOW_PANEL_EXPLORER_EVENT, type OpenPanelDirectoryDetail, type ShowPanelExplorerDetail } from './resolveChatFileLink';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelHostTabs } from './usePanelHostTabs';
import type { PanelNavigator } from './usePanelNavigator';
import type { PanelOwners } from './usePanelOwners';

interface UsePanelTreeRevealOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'routingRef' | 'dock'>,
    Pick<PanelOwners, 'targetOptions'>,
    Pick<PanelNavigator, 'tree' | 'modeColumnVisible' | 'showExplorer'>,
    Pick<PanelHostTabs, 'gitActive' | 'setGitExplorerOpen'> {
    chatId: string | null;
}

export function usePanelTreeReveal({
    workspaceId, routingRef, chatId, dock, targetOptions, tree, modeColumnVisible, showExplorer, gitActive, setGitExplorerOpen,
}: UsePanelTreeRevealOptions) {
    const { isOpen, mode, target } = dock;
    // "Reveal in Explorer" asks the tree to reveal a specific tab's file even when
    // the passive tracking above already points at it (and so would not re-fire).
    const [treeRevealRequest, setTreeRevealRequest] = useState<
        { ownerWorkspaceId: string; path: string; nonce: number; directory?: boolean } | null
    >(null);
    useEffect(() => {
        const onOpenDirectory = (event: Event) => {
            const detail = (event as CustomEvent<OpenPanelDirectoryDetail>).detail;
            if (!detail || detail.scopeWorkspaceId !== workspaceId || detail.chatId !== chatId) return;
            if ((detail.ownerRoutingRef ?? null) !== (routingRefForPanelOwner(routingRef, detail.ownerWorkspaceId) ?? null)) return;
            if (detail.ownerWorkspaceId !== target && !targetOptions.some(option =>
                option.workspaceId === detail.ownerWorkspaceId && !option.disabled)) return;
            if (!dock.setTarget(detail.ownerWorkspaceId)) {
                detail.handled = true; // A declined dirty-buffer prompt is not a routing error.
                return;
            }
            detail.handled = true;
            showExplorer();
            setTreeRevealRequest(prev => ({
                ownerWorkspaceId: detail.ownerWorkspaceId,
                path: detail.path,
                directory: true,
                nonce: (prev?.nonce ?? 0) + 1,
            }));
        };
        window.addEventListener(OPEN_PANEL_DIRECTORY_EVENT, onOpenDirectory);
        return () => window.removeEventListener(OPEN_PANEL_DIRECTORY_EVENT, onOpenDirectory);
    }, [workspaceId, chatId, routingRef, dock, showExplorer, target, targetOptions]);
    useEffect(() => {
        const onShowExplorer = (event: Event) => {
            const detail = (event as CustomEvent<ShowPanelExplorerDetail>).detail;
            if (detail.workspaceId !== workspaceId) return;
            detail.handled = true;
            if (detail.toggle && isOpen && mode === 'explorer' && modeColumnVisible) {
                if (gitActive) setGitExplorerOpen(false);
                else tree.setOpen(false);
            } else {
                showExplorer();
            }
        };
        window.addEventListener(SHOW_PANEL_EXPLORER_EVENT, onShowExplorer);
        return () => window.removeEventListener(SHOW_PANEL_EXPLORER_EVENT, onShowExplorer);
    }, [workspaceId, showExplorer, isOpen, mode, modeColumnVisible, gitActive, tree]);

    return { treeRevealRequest, setTreeRevealRequest };
}

export type PanelTreeReveal = ReturnType<typeof usePanelTreeReveal>;
