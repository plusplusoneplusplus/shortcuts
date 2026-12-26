/** The column at the panel's right edge that holds the Explorer tree or Search. */

import { cn } from '../../../ui/cn';
import { ContentSearchPanel } from '../explorer/ContentSearchPanel';
import { ExplorerPanel } from '../explorer/ExplorerPanel';
import { UNIFIED_TREE_MIN_WIDTH, maxUnifiedTreeWidth } from './unifiedPanelTree';
import { tr } from '../../../../i18n';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelFileOpening } from './usePanelFileOpening';
import type { PanelNavigator } from './usePanelNavigator';
import type { PanelOwners } from './usePanelOwners';
import type { PanelTreeReveal } from './usePanelTreeReveal';

interface PanelNavigatorColumnProps extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'filesPlaceholder' | 'explorerDeepLink' | 'dock'>,
    Pick<PanelNavigator, 'mountedModes' | 'navigatorOpen' | 'navigatorCoversPanel' | 'modeColumnVisible' | 'treeResize' | 'treeWidth'>,
    Pick<PanelOwners, 'targetRoutingRef'>,
    Pick<PanelTreeReveal, 'treeRevealRequest'>,
    Pick<PanelFileOpening, 'recordExplorerRoute' | 'openTreeFile' | 'openSearchMatch'> {
    /** The panel's width. */
    width: number;
    /** The active file, to highlight in the tree; null for one the tree cannot show. */
    trackedTreeFile: string | null | undefined;
}

export function PanelNavigatorColumn({
    workspaceId, filesPlaceholder, explorerDeepLink, dock, width, mountedModes, navigatorOpen, navigatorCoversPanel, modeColumnVisible,
    treeResize, treeWidth, targetRoutingRef, treeRevealRequest, trackedTreeFile, recordExplorerRoute, openTreeFile, openSearchMatch,
}: PanelNavigatorColumnProps) {
    const { mode, target } = dock;
    return (
        <div
            className={cn('flex min-h-0', navigatorCoversPanel ? 'min-w-0 flex-1' : 'flex-shrink-0')}
            style={{ display: modeColumnVisible ? undefined : 'none' }}
            data-testid={navigatorOpen ? 'unified-panel-tree' : 'unified-panel-mode-column'}
            data-mode={mode}
        >
            {/* Right-anchored column: drag left to widen it. */}
            <div
                className={cn(
                    'group relative flex w-1.5 flex-shrink-0 cursor-col-resize items-center justify-center border-l border-line dark:border-[#333]',
                    'hover:bg-accent/15 active:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 transition-colors',
                    treeResize.isDragging && 'bg-accent/20',
                )}
                style={navigatorCoversPanel ? { display: 'none' } : undefined}
                onMouseDown={treeResize.handleMouseDown}
                onTouchStart={treeResize.handleTouchStart}
                data-testid="unified-panel-tree-resize-handle"
                role="separator"
                aria-orientation="vertical"
                aria-label={tr('repoDetail.resizeFileTree')}
                aria-valuemin={UNIFIED_TREE_MIN_WIDTH}
                aria-valuemax={maxUnifiedTreeWidth(width)}
                aria-valuenow={treeWidth}
                tabIndex={0}
            />
            <div
                className={cn('flex min-h-0 flex-col overflow-hidden', navigatorCoversPanel ? 'min-w-0 flex-1' : 'flex-shrink-0')}
                style={navigatorCoversPanel ? undefined : { width: treeWidth }}
                data-tree-width={treeWidth}
            >
                {filesPlaceholder ? (
                    <div className="flex min-h-0 flex-1 items-start p-3 text-[12.5px] text-ink-soft dark:text-ink-dark-soft" data-testid="unified-panel-no-files">
                        {filesPlaceholder}
                    </div>
                ) : <>
                {mountedModes.has('explorer') && (
                    <div
                        className="flex min-h-0 flex-1 flex-col"
                        style={{ display: mode === 'explorer' ? undefined : 'none' }}
                        data-testid="unified-panel-explorer-mode"
                    >
                        <ExplorerPanel
                            key={targetRoutingRef ?? target}
                            workspaceId={target}
                            routingRef={targetRoutingRef}
                            // Same rule as an Explorer tab: only a column pointed at the panel's own
                            // workspace may write the explorer deep-link hash, or a group member's
                            // file click would navigate out of the group.
                            deepLink={explorerDeepLink && target === workspaceId}
                            onRouteWrite={recordExplorerRoute}
                            mode="sidebar"
                            activeFilePath={trackedTreeFile}
                            revealRequest={
                                treeRevealRequest?.ownerWorkspaceId === target
                                    ? treeRevealRequest
                                    : undefined
                            }
                            onOpenFile={openTreeFile}
                        />
                    </div>
                )}
                {mountedModes.has('search') && (
                    <div
                        className="flex min-h-0 flex-1 flex-col"
                        style={{ display: mode === 'search' ? undefined : 'none' }}
                        data-testid="unified-panel-search-mode"
                    >
                        <ContentSearchPanel
                            key={targetRoutingRef ?? target}
                            workspaceId={target}
                            routingRef={targetRoutingRef}
                            stateKey={targetRoutingRef ?? target}
                            onOpenMatch={openSearchMatch}
                            narrow={!navigatorCoversPanel && treeWidth < 300}
                        />
                    </div>
                )}
                </>}
            </div>
        </div>
    );
}
