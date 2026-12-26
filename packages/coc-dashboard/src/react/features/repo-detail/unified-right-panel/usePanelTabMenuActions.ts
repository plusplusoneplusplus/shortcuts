/** The right-click menu of a tab in the strip. */

import { useCallback, useEffect, useState } from 'react';
import { duplicateBrowserTabInput } from './unifiedBrowserTabs';
import { unifiedTabId } from './unifiedPanelTabsModel';
import { useToast } from '../../../ui/Toast';
import { copyToClipboard, copyText } from '../../../utils/format';
import { unifiedPanelAbsoluteFilePath, unifiedPanelBulkCloseTargets, unifiedPanelRelativeFilePath, type UnifiedPanelTabMenuAction } from './unifiedPanelTabMenuModel';
import { tr } from '../../../../i18n';
import type { RefObject } from 'react';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelNavigator } from './usePanelNavigator';
import type { PanelOwners } from './usePanelOwners';
import type { PanelTabClosing } from './usePanelTabClosing';
import type { PanelTreeReveal } from './usePanelTreeReveal';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelTabMenuActionsOptions extends
    Pick<UnifiedRightPanelProps, 'dock'>,
    Pick<UnifiedPanelTabsApi, 'tabs' | 'promote' | 'openBeside'>,
    Pick<PanelTabClosing, 'requestClose' | 'requestBulkClose'>,
    Pick<PanelOwners, 'rootPathForTab'>,
    Pick<PanelNavigator, 'showExplorer'>,
    Pick<PanelTreeReveal, 'setTreeRevealRequest'> {
    chatId: string | null;
    panelRootRef: RefObject<HTMLDivElement | null>;
    dirtyIds: ReadonlySet<string>;
    openToSide: (tabId: string) => void;
    addToast: ReturnType<typeof useToast>['addToast'];
}

export function usePanelTabMenuActions({
    chatId, dock, panelRootRef, tabs, dirtyIds, promote, openBeside, requestClose, requestBulkClose,
    rootPathForTab, openToSide, showExplorer, setTreeRevealRequest, addToast,
}: UsePanelTabMenuActionsOptions) {
    // A tab opened from a keyboard or menu gesture (a reopened or duplicated web
    // tab) takes focus in the strip once it renders.
    const [focusTabId, setFocusTabId] = useState<string | null>(null);
    useEffect(() => {
        if (focusTabId === null) return;
        setFocusTabId(null);
        Array.from(panelRootRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])
            .find(tab => tab.getAttribute('data-testid') === `unified-panel-tab-${focusTabId}`)?.focus();
    }, [focusTabId, tabs]);

    const handleTabMenuAction = useCallback((action: UnifiedPanelTabMenuAction, tabId: string) => {
        const tab = tabs.find(candidate => candidate.id === tabId);
        if (!tab) return;
        if (action === 'keep-open') {
            promote(tabId);
            return;
        }
        if (action === 'close') {
            requestClose(tabId);
            return;
        }
        if (
            action === 'close-others'
            || action === 'close-right'
            || action === 'close-saved'
            || action === 'close-all'
        ) {
            requestBulkClose(unifiedPanelBulkCloseTargets(tabs, tabId, action, dirtyIds));
            return;
        }
        if (action === 'duplicate') {
            const input = duplicateBrowserTabInput(tab, chatId);
            if (!input) {
                addToast(tr('repoDetail.thisTabCannotBeDuplicated'), 'error');
                return;
            }
            openBeside(input, tabId);
            setFocusTabId(unifiedTabId(input));
            return;
        }
        if (action === 'copy-path') {
            const path = unifiedPanelAbsoluteFilePath(tab, rootPathForTab(tab));
            if (!path) {
                addToast(tr('repoDetail.filePathIsUnavailable'), 'error');
                return;
            }
            void copyToClipboard(path).then(
                () => addToast(tr('repoDetail.pathCopied'), 'success'),
                () => addToast(tr('repoDetail.failedToCopyFilePath'), 'error'),
            );
            return;
        }
        if (tab.kind !== 'file') return;
        if (action === 'open-to-side') {
            openToSide(tabId);
            return;
        }
        if (action === 'copy-relative-path') {
            const path = unifiedPanelRelativeFilePath(tab);
            if (path) void copyText(path);
            return;
        }
        if (action === 'reveal-in-explorer') {
            const path = unifiedPanelRelativeFilePath(tab);
            if (!path || !dock.setTarget(tab.ownerWorkspaceId)) return;
            showExplorer();
            setTreeRevealRequest(prev => ({
                ownerWorkspaceId: tab.ownerWorkspaceId,
                path,
                nonce: (prev?.nonce ?? 0) + 1,
            }));
        }
    }, [addToast, chatId, dirtyIds, dock, openBeside, openToSide, promote, requestBulkClose, requestClose, rootPathForTab, showExplorer, tabs]);

    return { handleTabMenuAction, setFocusTabId };
}
