/** The row above a source split: each pane's file, and its close button. */

import { cn } from '../../../ui/cn';
import { SOURCE_SPLIT_DIVIDER_WIDTH } from './unifiedPanelSourceSplit';
import { dirtyCloseLabel } from './unifiedDirtyClose';
import type { UnifiedPanelTab } from './unifiedPanelTabsModel';
import { tr } from '../../../../i18n';
import type { SourceSplitState } from './unifiedPanelSourceSplit';
import type { PanelSourceSplit } from './usePanelSourceSplit';
import type { usePanelSourceSplitActions } from './usePanelSourceSplitActions';

interface PanelSplitHeaderProps extends
    Pick<PanelSourceSplit, 'splitLeftBasis'>,
    Pick<ReturnType<typeof usePanelSourceSplitActions>, 'focusSourcePane' | 'closeSourcePane'> {
    split: SourceSplitState;
    tabs: readonly UnifiedPanelTab[];
    dirtyIds: ReadonlySet<string>;
}

export function PanelSplitHeader({ split, splitLeftBasis, tabs, dirtyIds, focusSourcePane, closeSourcePane }: PanelSplitHeaderProps) {
    return (
        <div
            className="flex h-[24px] flex-shrink-0 border-b border-[#e5e5e5] bg-[#f8f8f8] text-[11px] dark:border-[#333] dark:bg-panel-dark"
            data-testid="unified-panel-split-header"
        >
            {(['left', 'right'] as const).map(pane => {
                const paneTab = tabs.find(tab => tab.id === split[pane]);
                const focused = split.focus === pane;
                return (
                    <div
                        key={pane}
                        className={cn(
                            'flex min-w-0 items-center gap-1 border-t-2 px-2',
                            focused ? 'border-accent dark:border-accent-dark' : 'border-transparent',
                        )}
                        style={pane === 'left'
                            ? { flex: `0 0 ${splitLeftBasis}`, marginRight: SOURCE_SPLIT_DIVIDER_WIDTH }
                            : { flex: '1 1 0' }}
                        data-testid={`unified-panel-split-pane-header-${pane}`}
                        data-focused={focused ? 'true' : 'false'}
                    >
                        <button
                            type="button"
                            className="min-w-0 flex-1 truncate border-none bg-transparent p-0 text-left text-[#3b3b3b] dark:text-ink-dark"
                            aria-pressed={focused}
                            title={paneTab ? dirtyCloseLabel(paneTab) : undefined}
                            onClick={() => focusSourcePane(pane)}
                            data-testid={`unified-panel-split-pane-label-${pane}`}
                        >
                            {paneTab?.label}
                            {paneTab?.repoLabel ? <span className="sr-only"> — {paneTab.repoLabel}</span> : null}
                            {paneTab && dirtyIds.has(paneTab.id) ? <span aria-label={tr('repoDetail.unsavedChanges')}> ●</span> : null}
                        </button>
                        <button
                            type="button"
                            aria-label={tr('repoDetail.closePanePane', { pane })}
                            title={tr('repoDetail.closePanePane', { pane })}
                            className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border-none bg-transparent p-0 text-ink-soft hover:bg-black/10 dark:text-ink-dark-muted dark:hover:bg-white/10"
                            onClick={() => closeSourcePane(pane)}
                            data-testid={`unified-panel-split-close-${pane}`}
                        >
                            ×
                        </button>
                    </div>
                );
            })}
        </div>
    );
}
