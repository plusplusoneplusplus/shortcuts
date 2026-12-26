/** Where a file tab dragged from the strip lands to open beside the current file. */

import { cn } from '../../../ui/cn';
import { tr } from '../../../../i18n';
import type { PanelSourceSplit } from './usePanelSourceSplit';
import type { usePanelSourceSplitActions } from './usePanelSourceSplitActions';

interface PanelSplitDropTargetProps extends
    Pick<PanelSourceSplit, 'draggedTabId' | 'setDraggedTabId' | 'splitDropHover' | 'setSplitDropHover'>,
    Pick<ReturnType<typeof usePanelSourceSplitActions>, 'openToSide'> {}

export function PanelSplitDropTarget({
    draggedTabId, setDraggedTabId, splitDropHover, setSplitDropHover, openToSide,
}: PanelSplitDropTargetProps) {
    return (
        <div
            className={cn(
                'absolute inset-y-0 right-0 z-20 flex w-1/2 items-center justify-center border-2 border-dashed text-xs',
                splitDropHover
                    ? 'border-accent bg-accent/15 text-accent dark:border-accent-dark dark:text-accent-dark'
                    : 'border-transparent bg-accent/5 text-transparent',
            )}
            data-testid="unified-panel-split-drop-target"
            data-hover={splitDropHover ? 'true' : 'false'}
            onDragEnter={event => {
                event.preventDefault();
                setSplitDropHover(true);
            }}
            onDragOver={event => {
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                setSplitDropHover(true);
            }}
            onDragLeave={() => setSplitDropHover(false)}
            onDrop={event => {
                event.preventDefault();
                const tabId = draggedTabId;
                setDraggedTabId(null);
                setSplitDropHover(false);
                if (tabId !== null) openToSide(tabId);
            }}
        >
            {tr('repoDetail.openToTheRight')}
        </div>
    );
}
