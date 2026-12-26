/** The chat list's sections of live tasks: running, queued (reorderable, with pause markers) and frozen. */

import { cn } from '../../ui';
import { useQueueDragDrop } from '../../queue/hooks/useQueueDragDrop';
import { useQueueTouchDragDrop } from '../../queue/hooks/useQueueTouchDragDrop';
import { isSpawnedTreeEntry } from './spawned-tree-grouping';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { PauseInsertZone, PauseMarkerRow } from './ChatListPauseMenus';
import { tr } from '../../../i18n';
import type { ChatListPaneProps } from './ChatListPane';
import type { ChatListGroups } from './hooks/useChatListGroups';
import type { ChatListQueueControls } from './hooks/useChatListQueueControls';
import type { RenderChatListRow } from './hooks/useChatListRow';
import type { ChatListRowGroups } from './hooks/useChatListRowGroups';
import type { ChatListSectionVisibility } from './hooks/useChatListSectionVisibility';
import type { ChatListTasks } from './hooks/useChatListTasks';

interface ChatListQueueSectionsProps {
    pane: Pick<ChatListPaneProps, 'isMobile' | 'queued'>;
    tasks: ChatListTasks;
    groups: ChatListGroups;
    queueControls: ChatListQueueControls;
    visibility: ChatListSectionVisibility;
    renderChatListRow: RenderChatListRow;
    renderSpawnedTreeEntry: ChatListRowGroups['renderSpawnedTreeEntry'];
    quotaData: ReturnType<typeof useAgentProvidersQuota>['quotaData'];
}

export function ChatListQueueSections({
    pane, tasks, groups, queueControls, visibility, renderChatListRow, renderSpawnedTreeEntry, quotaData,
}: ChatListQueueSectionsProps) {
    const { isMobile, queued } = pane;
    const { visibleTabFilteredQueued, activeQueued, frozenQueued } = tasks;
    const { activityRunningEntries, activityRangeRows } = groups;
    const {
        insertingPauseAt, setInsertingPauseAt, pauseMarkerMenuIndex, setPauseMarkerMenuIndex,
        openPauseMarkerMenu, handleInsertPauseMarker, handleRemovePauseMarker, handleMoveToPosition,
    } = queueControls;
    const { showRunning, setShowRunning, showQueued, setShowQueued, showFrozen, setShowFrozen } = visibility;

    const {
        draggedTaskId,
        dropTargetIndex,
        dropPosition,
        createDragStartHandler,
        createDragEndHandler,
        createDragOverHandler,
        createDragEnterHandler,
        createDragLeaveHandler,
        createDropHandler,
    } = useQueueDragDrop();

    const touchDrag = useQueueTouchDragDrop();

    // Merge drag state from desktop (HTML5) and mobile (touch) hooks
    const activeDraggedTaskId = draggedTaskId || touchDrag.draggedTaskId;
    const activeDropTargetIndex = dropTargetIndex ?? touchDrag.dropTargetIndex;
    const activeDropPosition = dropPosition || touchDrag.dropPosition;

    return (
        <>
            {activityRunningEntries.length > 0 && (
                <div data-section="running" className="-mx-2 md:-mx-4">
                    <button
                        type="button"
                        className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-accent/[0.07] dark:bg-accent-dark/[0.10] border-line/80 dark:border-line-dark/80 hover:brightness-95 transition-[filter]"
                        onClick={() => setShowRunning(!showRunning)}
                        data-testid="running-tasks-section-toggle"
                        aria-expanded={showRunning}
                    >
                        <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-accent dark:text-accent-dark">
                            <span className="text-[10px]">{showRunning ? '▼' : '▶'}</span>
                            <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark animate-pulse" aria-hidden="true" />
                            {tr('chat.runningTasks')}
                        </span>
                        <span className="text-[10px] leading-none font-mono tabular-nums text-accent dark:text-accent-dark font-semibold">{activityRunningEntries.length}</span>
                    </button>
                    {showRunning && (
                        <div className="flex flex-col">
                            {activityRunningEntries.map(entry => {
                                if (isSpawnedTreeEntry(entry)) return renderSpawnedTreeEntry(entry, activityRangeRows);
                                return renderChatListRow(entry, activityRangeRows, { taskStatus: 'running' });
                            })}
                        </div>
                    )}
                </div>
            )}

            {activeQueued.length > 0 && (
                <div data-section="queued" className="-mx-2 md:-mx-4">
                    <button
                        type="button"
                        className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80 hover:bg-[#f5f5f5] dark:hover:bg-panel-dark transition-colors"
                        onClick={() => setShowQueued(!showQueued)}
                        data-testid="queued-tasks-section-toggle"
                        aria-expanded={showQueued}
                    >
                        <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                            <span className="text-[10px]">{showQueued ? '▼' : '▶'}</span>
                            {tr('chat.queuedTasks')}
                        </span>
                        <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{activeQueued.filter((t: any) => t.kind !== 'pause-marker').length}</span>
                    </button>
                    {showQueued && (
                        <div className="flex flex-col">
                            {!isMobile && (
                                <PauseInsertZone
                                    index={-1}
                                    active={insertingPauseAt === -1 || pauseMarkerMenuIndex === -1}
                                    menuOpen={pauseMarkerMenuIndex === -1}
                                    onCloseMenu={() => { setPauseMarkerMenuIndex(null); setInsertingPauseAt(null); }}
                                    onMouseEnter={() => setInsertingPauseAt(-1)}
                                    onMouseLeave={() => setInsertingPauseAt(null)}
                                    onClick={() => openPauseMarkerMenu(-1)}
                                    onSelectDuration={(options) => handleInsertPauseMarker(-1, options)}
                                    quotaData={quotaData}
                                />
                            )}
                            {activeQueued.map((item: any) => {
                                // Drag indexes stay positions in the full visible queue
                                // (frozen rows included) so reorders keep their old mapping.
                                const index = visibleTabFilteredQueued.indexOf(item);
                                const globalIndex = queued.findIndex((q: any) => q.id === item.id);
                                if (item.kind === 'pause-marker') {
                                    return (
                                        <PauseMarkerRow
                                            key={item.id}
                                            markerId={item.id}
                                            durationHours={item.durationHours}
                                            scope={item.scope}
                                            onRemove={() => handleRemovePauseMarker(item.id)}
                                        />
                                    );
                                }
                                return (
                                    <div key={item.id}>
                                        <div
                                            data-queue-index={index}
                                            draggable={!isMobile}
                                            onDragStart={isMobile ? undefined : createDragStartHandler(item.id, index)}
                                            onDragEnd={isMobile ? undefined : createDragEndHandler()}
                                            onDragOver={isMobile ? undefined : createDragOverHandler(index)}
                                            onDragEnter={isMobile ? undefined : createDragEnterHandler(index)}
                                            onDragLeave={isMobile ? undefined : createDragLeaveHandler(index)}
                                            onDrop={isMobile ? undefined : createDropHandler(index, handleMoveToPosition)}
                                            onTouchStart={isMobile ? touchDrag.createTouchStartHandler(item.id, index, handleMoveToPosition) : undefined}
                                            className={cn(
                                                !isMobile && 'cursor-grab active:cursor-grabbing',
                                                activeDraggedTaskId === item.id && 'opacity-40',
                                                activeDropTargetIndex === index && activeDropPosition === 'above' && 'border-t-2 border-[#007fd4]',
                                                activeDropTargetIndex === index && activeDropPosition === 'below' && 'border-b-2 border-[#007fd4]',
                                            )}
                                        >
                                            {renderChatListRow(item, activeQueued, { taskStatus: 'queued' })}
                                        </div>
                                        {!isMobile && (
                                            <PauseInsertZone
                                                index={globalIndex}
                                                active={insertingPauseAt === globalIndex || pauseMarkerMenuIndex === globalIndex}
                                                menuOpen={pauseMarkerMenuIndex === globalIndex}
                                                onCloseMenu={() => { setPauseMarkerMenuIndex(null); setInsertingPauseAt(null); }}
                                                onMouseEnter={() => setInsertingPauseAt(globalIndex)}
                                                onMouseLeave={() => setInsertingPauseAt(null)}
                                                onClick={() => openPauseMarkerMenu(globalIndex)}
                                                onSelectDuration={(options) => handleInsertPauseMarker(globalIndex, options)}
                                                quotaData={quotaData}
                                            />
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            )}

            {frozenQueued.length > 0 && (
                <div data-section="frozen" className="-mx-2 md:-mx-4">
                    <button
                        type="button"
                        className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80 hover:bg-[#f5f5f5] dark:hover:bg-panel-dark transition-colors"
                        onClick={() => setShowFrozen(!showFrozen)}
                        data-testid="frozen-tasks-section-toggle"
                        aria-expanded={showFrozen}
                    >
                        <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                            <span className="text-[10px]">{showFrozen ? '▼' : '▶'}</span>
                            <span aria-hidden="true">❄️</span>
                            {tr('chat.frozenTasks')}
                        </span>
                        <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{frozenQueued.length}</span>
                    </button>
                    {showFrozen && (
                        <div className="flex flex-col">
                            {frozenQueued.map((item: any) => (
                                <div key={item.id}>
                                    {renderChatListRow(item, frozenQueued, { taskStatus: 'queued' })}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </>
    );
}
