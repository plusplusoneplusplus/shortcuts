/** Quick Open (files and symbols) and Exact Open: whether they show, and what a pick opens. */

import { useCallback, useState } from 'react';
import { fileNameOf } from './unifiedTabLabels';
import type { QuickOpenResult } from '../explorer/QuickOpen';
import type { PaletteMode } from '../explorer/paletteQuery';
import { TRUSTED_PATH_PREFIX, fileName as trustedFileName } from '../explorer/ExactOpen';
import { getRepoGroup } from '../../../repos/repoGroupService';
import { activateWorkspaceRouteForBaseUrl, hasWorkspaceRouteForBaseUrl } from '../../../repos/cloneRegistry';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import { tr } from '../../../../i18n';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelFileOpening } from './usePanelFileOpening';
import type { PanelNavigator } from './usePanelNavigator';
import type { PanelOwners } from './usePanelOwners';

interface UsePanelQuickOpenOptions extends
    Pick<UnifiedRightPanelProps, 'routingRef' | 'repoGroup' | 'dock'>,
    Pick<PanelOwners, 'targetRoutingRef' | 'targetLabel'>,
    Pick<PanelNavigator, 'showExplorer'>,
    Pick<PanelFileOpening, 'openTreeFile' | 'openNavigationFile' | 'openFileForOwner'> {}

export function usePanelQuickOpen({
    routingRef, repoGroup, dock, targetRoutingRef, targetLabel, showExplorer, openTreeFile, openNavigationFile, openFileForOwner,
}: UsePanelQuickOpenOptions) {
    const { target } = dock;
    // ------------------------------------------------------------------
    // Quick Open (Ctrl/Cmd+P) and Exact Open (Ctrl/Cmd+O)
    // ------------------------------------------------------------------
    //
    // The panel owns these itself rather than borrowing them from the Explorer
    // in its tree column: the column is collapsible, and a collapsed column used
    // to mean no listener at all. So the shortcut works with the tree open, with
    // it closed, and with the panel showing nothing but its empty state.

    const [quickOpenVisible, setQuickOpenVisible] = useState(false);
    /** Which question the palette opens on: Ctrl+P files, Ctrl+, symbols. */
    const [paletteMode, setPaletteMode] = useState<PaletteMode>('files');
    const [exactOpenVisible, setExactOpenVisible] = useState(false);

    /**
     * A file picked in either dialog. Same shape as the Explorer's own `handleQuickOpenSelect`: a trusted absolute
     * path is deliberate and unwritable, so it lands as a pinned tab, and everything else takes the preview slot
     * exactly as a single click in the tree would.
     */
    const handlePanelFileSelect = useCallback((filePath: string) => {
        setQuickOpenVisible(false);
        setExactOpenVisible(false);
        // The open bit is set even when the panel is currently too narrow for `isUnifiedTreeVisible` to show the
        // column: the bit is what the user asked for, and widening the panel later brings the tree back.
        showExplorer(true);
        if (filePath.startsWith(TRUSTED_PATH_PREFIX)) {
            const name = trustedFileName(filePath.slice(TRUSTED_PATH_PREFIX.length));
            openTreeFile({ path: filePath, name }, { preview: false });
            return;
        }
        const name = filePath.includes('/') ? filePath.slice(filePath.lastIndexOf('/') + 1) : filePath;
        openTreeFile({ path: filePath, name }, { preview: true });
    }, [showExplorer, openTreeFile]);

    /** A row picked in the palette, file or symbol. */
    const handleQuickOpenSelect = useCallback(async (
        result: QuickOpenResult,
        position?: { line: number; column: number },
    ) => {
        if (!('workspaceId' in result) || !repoGroup) {
            if (position) {
                openNavigationFile(
                    { path: result.path, name: fileNameOf(result.path), ...position },
                    { ownerWorkspaceId: target, ownerRoutingRef: targetRoutingRef, repoLabel: targetLabel },
                );
                setQuickOpenVisible(false);
                return;
            }
            handlePanelFileSelect(result.path);
            return;
        }

        let latest;
        try {
            latest = await getRepoGroup(repoGroup.id, repoGroup.baseUrl);
        } catch {
            return { error: tr('repoDetail.thisRepositoryIsNoLongerAvailable2'), retry: true };
        }
        const member = latest.repos.find(candidate => candidate.id === result.workspaceId);
        if (!member || member.missing) {
            return { error: tr('repoDetail.thisRepositoryIsNoLongerAvailable2'), retry: true };
        }
        if (
            repoGroup.baseUrl &&
            !hasWorkspaceRouteForBaseUrl(result.workspaceId, repoGroup.baseUrl)
        ) {
            return { error: tr('repoDetail.thisRepositoryIsNoLongerAvailable2'), retry: true };
        }
        if (result.workspaceId !== target && dock.setTarget(result.workspaceId) === false) {
            return false;
        }
        if (repoGroup.baseUrl) {
            activateWorkspaceRouteForBaseUrl(result.workspaceId, repoGroup.baseUrl);
        }

        // Past the liveness and routing guards this pick is going to open something, so the palette is done —
        // otherwise it stays stacked over the file it just opened. The single-repo branch closes the same way.
        setQuickOpenVisible(false);
        showExplorer(true);
        const name = fileNameOf(result.path);
        if (position) {
            openNavigationFile({ path: result.path, name, ...position }, {
                ownerWorkspaceId: result.workspaceId,
                ownerRoutingRef: routingRefForPanelOwner(routingRef, result.workspaceId),
                repoLabel: result.repoName,
            });
            return;
        }
        openFileForOwner(
            { path: result.path, name },
            { preview: true },
            result.workspaceId,
            routingRefForPanelOwner(routingRef, result.workspaceId),
            result.repoName,
        );
    }, [
        openNavigationFile,
        targetRoutingRef,
        targetLabel,
        repoGroup,
        target,
        dock,
        showExplorer,
        openFileForOwner,
        handlePanelFileSelect,
        routingRef,
    ]);

    return {
        quickOpenVisible, setQuickOpenVisible, paletteMode, setPaletteMode, exactOpenVisible, setExactOpenVisible,
        handleQuickOpenSelect, handlePanelFileSelect,
    };
}

export type PanelQuickOpen = ReturnType<typeof usePanelQuickOpen>;
