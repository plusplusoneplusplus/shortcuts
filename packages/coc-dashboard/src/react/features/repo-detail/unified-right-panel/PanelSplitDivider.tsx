/** The handle between the panes of a source split; drag it or use the arrow keys. */

import { SOURCE_SPLIT_DIVIDER_WIDTH, SOURCE_SPLIT_RATIO_STEP } from './unifiedPanelSourceSplit';
import { tr } from '../../../../i18n';
import type { PanelSourceSplit } from './usePanelSourceSplit';
import type { usePanelSourceSplitActions } from './usePanelSourceSplitActions';

interface PanelSplitDividerProps extends
    Pick<PanelSourceSplit, 'splitRatio'>,
    Pick<ReturnType<typeof usePanelSourceSplitActions>, 'setSourceSplitRatio' | 'startSourceSplitResize'> {}

export function PanelSplitDivider({ splitRatio, setSourceSplitRatio, startSourceSplitResize }: PanelSplitDividerProps) {
    return (
        <div
            role="separator"
            aria-orientation="vertical"
            aria-label={tr('repoDetail.resizeSourcePanes')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(splitRatio * 100)}
            tabIndex={0}
            className="flex-shrink-0 cursor-col-resize bg-[#e5e5e5] hover:bg-accent/40 focus-visible:bg-accent/60 focus-visible:outline-none dark:bg-[#333]"
            style={{ order: 1, width: SOURCE_SPLIT_DIVIDER_WIDTH }}
            data-testid="unified-panel-split-divider"
            onMouseDown={startSourceSplitResize}
            onKeyDown={event => {
                const next = event.key === 'ArrowLeft' ? splitRatio - SOURCE_SPLIT_RATIO_STEP
                    : event.key === 'ArrowRight' ? splitRatio + SOURCE_SPLIT_RATIO_STEP
                        : event.key === 'Home' ? 0
                            : event.key === 'End' ? 1 : null;
                if (next === null) return;
                event.preventDefault();
                setSourceSplitRatio(next);
            }}
        />
    );
}
