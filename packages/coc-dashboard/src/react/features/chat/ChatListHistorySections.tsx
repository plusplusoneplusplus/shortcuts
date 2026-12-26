/** The chat list's sections of finished tasks: pinned, folders, completed by age, and archived. */

import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { cn } from '../../ui';
import { useCocClient } from '../../repos/cloneRouting';
import { CopilotCliSessionsSection } from './CopilotCliSessionsSection';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { HistoryGroupHeader, computeAggregateMode } from '../git/commits/HistoryGroupHeader';
import type { RalphSession } from './ralph-session-grouping';
import { isSpawnedTreeEntry } from './spawned-tree-grouping';
import { entryHasUnseen } from './chat-list-history-range';
import type { ChatListContextMenuState } from './chat-list-context-menu';
import { tr } from '../../../i18n';
import type { ChatListPaneProps } from './ChatListPane';
import type { ChatListGroups } from './hooks/useChatListGroups';
import type { RenderChatListRow } from './hooks/useChatListRow';
import type { ChatListRowGroups } from './hooks/useChatListRowGroups';
import type { ChatListSectionVisibility } from './hooks/useChatListSectionVisibility';
import type { ChatListTasks } from './hooks/useChatListTasks';

interface ChatListHistorySectionsProps {
    pane: Pick<ChatListPaneProps, 'unseenProcessIds' | 'onMarkAllRead' | 'workspaceId' | 'onSelectTask' | 'onRefresh' | 'hasMore' | 'loadingMore' | 'onLoadMore'>;
    tasks: ChatListTasks;
    groups: ChatListGroups;
    visibility: ChatListSectionVisibility;
    rowGroups: ChatListRowGroups;
    renderChatListRow: RenderChatListRow;
    pinnedChatIds: Set<string> | undefined;
    selectedHistoryIds: Set<string>;
    setSelectedHistoryIds: Dispatch<SetStateAction<Set<string>>>;
    setAnchorHistoryId: Dispatch<SetStateAction<string | null>>;
    setContextMenu: Dispatch<SetStateAction<ChatListContextMenuState | null>>;
    /** Plan-file groups the user opened; the rest render collapsed. */
    expandedGroupState: { workspaceId?: string; groups: Set<string> };
    toggleGroup: (planFilePath: string) => void;
    searchQuery: string;
    cloneClient: ReturnType<typeof useCocClient>;
}

export function ChatListHistorySections({
    pane, tasks, groups, visibility, rowGroups, renderChatListRow, pinnedChatIds,
    selectedHistoryIds, setSelectedHistoryIds, setAnchorHistoryId, setContextMenu,
    expandedGroupState, toggleGroup, searchQuery, cloneClient,
}: ChatListHistorySectionsProps) {
    const { unseenProcessIds, onMarkAllRead, workspaceId, onSelectTask, onRefresh, hasMore, loadingMore, onLoadMore } = pane;
    const { visibleTabFilteredRunning, visibleFilteredArchived, archivedSpawnedTreeGroups } = tasks;
    const {
        pinnedActivityEntries, pinnedActivityMarkReadTasks, activityFolderRows, activityRangeRows,
        dateBucketedHistory, activityCompletedEntries, activityCompletedMarkReadTasks,
    } = groups;
    const { showPinned, setShowPinned, showHistory, setShowHistory, showArchived, setShowArchived } = visibility;
    const { renderRalphSessionGroup, renderSpawnedTreeEntry, renderFoldersSection, renderPinnedActivityEntry, unfiledDropProps } = rowGroups;

    // Count pinned tasks that are still running (not yet in history)
    const pinnedRunningCount = useMemo(() => {
        if (!pinnedChatIds) return 0;
        return visibleTabFilteredRunning.filter(t => pinnedChatIds.has(t.id)).length;
    }, [visibleTabFilteredRunning, pinnedChatIds]);

    return (
                <>
            {(pinnedActivityEntries.length > 0 || pinnedRunningCount > 0) && (
                <div data-section="pinned" className="-mx-2 md:-mx-4">
                    <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                        <button
                            type="button"
                            className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                            onClick={() => setShowPinned(!showPinned)}
                            data-testid="pinned-chats-section-toggle"
                            aria-expanded={showPinned}
                        >
                            <span className="text-[10px]">{showPinned ? '▼' : '▶'}</span>
                            <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark" aria-hidden="true" />
                            {tr('chat.pinned')}
                            {unseenProcessIds && (() => {
                                const count = pinnedActivityEntries.filter(entry => entryHasUnseen(entry, unseenProcessIds)).length;
                                return count > 0 ? (
                                    <span className="ml-1 text-[9px] bg-accent text-white px-1.5 py-px rounded-full" data-testid="unseen-pinned-count-badge">{count}</span>
                                ) : null;
                            })()}
                        </button>
                        <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{pinnedActivityEntries.length + pinnedRunningCount}</span>
                        {onMarkAllRead && unseenProcessIds && pinnedActivityEntries.some(entry => entryHasUnseen(entry, unseenProcessIds)) && (
                            <button
                                className="text-[10px] text-accent dark:text-accent-dark hover:underline transition-colors"
                                onClick={() => onMarkAllRead(pinnedActivityMarkReadTasks)}
                                data-testid="mark-all-read-pinned-btn"
                            >
                                {tr('chat.markAllRead')}
                            </button>
                        )}
                    </div>
                    {showPinned && (
                        <div className="flex flex-col">
                            {pinnedActivityEntries.map(renderPinnedActivityEntry)}
                        </div>
                    )}
                </div>
            )}

            {renderFoldersSection(activityFolderRows, activityRangeRows)}

            {activityCompletedEntries.length > 0 && (
                <div data-section="completed" className="-mx-2 md:-mx-4" {...unfiledDropProps}>
                    <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                        <button
                            type="button"
                            className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                            onClick={() => { setShowHistory(!showHistory); setSelectedHistoryIds(new Set()); setAnchorHistoryId(null); }}
                            aria-expanded={showHistory}
                        >
                            <span className="text-[10px]">{showHistory ? '▼' : '▶'}</span>
                            {tr('chat.completedTasks')}
                            {unseenProcessIds && (() => {
                                const count = activityCompletedEntries.filter(entry => entryHasUnseen(entry, unseenProcessIds)).length;
                                return count > 0 ? (
                                    <span className="ml-1 text-[9px] bg-accent text-white px-1.5 py-px rounded-full" data-testid="unseen-count-badge">{count}</span>
                                ) : null;
                            })()}
                        </button>
                        <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{activityCompletedEntries.length}</span>
                        {onMarkAllRead && unseenProcessIds && activityCompletedEntries.some(entry => entryHasUnseen(entry, unseenProcessIds)) && (
                            <button
                                className="text-[10px] text-accent dark:text-accent-dark hover:underline transition-colors"
                                onClick={() => onMarkAllRead(activityCompletedMarkReadTasks)}
                                data-testid="mark-all-read-btn"
                            >
                                {tr('chat.markAllRead')}
                            </button>
                        )}
                        {selectedHistoryIds.size >= 2 && (
                            <span className="inline-flex items-center gap-1 text-[10px] bg-accent/15 text-accent dark:bg-accent-dark/15 dark:text-accent-dark px-2 py-0.5 rounded-full" data-testid="selection-count-pill">
                                {tr('chat.sizeSelected', { size: selectedHistoryIds.size })}
                                <button className="leading-none hover:text-red-500" onClick={() => { setSelectedHistoryIds(new Set()); setAnchorHistoryId(null); }} data-testid="selection-clear-btn">✕</button>
                            </span>
                        )}
                    </div>
                    {showHistory && (
                        <div className="flex flex-col">
                            {(() => {
                                const renderEntry = (entry: any) => {
                                    if (isSpawnedTreeEntry(entry)) {
                                        return renderSpawnedTreeEntry(entry, activityRangeRows);
                                    }
                                    if (entry.kind === 'ralph-session') {
                                        return renderRalphSessionGroup(entry as RalphSession, activityRangeRows);
                                    }
                                    if (entry.kind === 'group') {
                                        const expanded = expandedGroupState.workspaceId === workspaceId && expandedGroupState.groups.has(entry.planFilePath);
                                        const aggregateMode = computeAggregateMode(entry.children);
                                        const groupHasUnseen = !!unseenProcessIds && entry.children.some((c: any) => unseenProcessIds.has(c.id));
                                        return (
                                            <div
                                                key={entry.planFilePath}
                                                data-testid="history-group"
                                                data-expanded={expanded ? 'true' : 'false'}
                                                className={cn(expanded && 'bg-[#f7f7f8] dark:bg-[#1f1f20]/80')}
                                            >
                                                <HistoryGroupHeader
                                                    group={entry}
                                                    isExpanded={expanded}
                                                    isUnseen={groupHasUnseen}
                                                    aggregateMode={aggregateMode}
                                                    onToggle={() => toggleGroup(entry.planFilePath)}
                                                    onContextMenu={e => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        const ids = entry.children.map((c: any) => c.id);
                                                        setSelectedHistoryIds(new Set(ids));
                                                        setContextMenu({ x: e.clientX, y: e.clientY, taskId: ids[0], taskStatus: 'completed', bulkIds: ids });
                                                    }}
                                                />
                                                {expanded && (
                                                    <div
                                                        className="flex flex-col ml-3 pl-2 border-l border-line dark:border-line-dark"
                                                        data-testid="history-group-children"
                                                    >
                                                        {entry.children.map((task: any) => renderChatListRow(task, entry.children, { taskStatus: 'completed', isGroupChild: true }))}
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    }
                                    return renderChatListRow(entry, activityRangeRows, { taskStatus: 'completed' });
                                };
                                const dateSections = [
                                    { id: 'today' as const, label: tr('chat.today'), items: dateBucketedHistory.today },
                                    { id: 'week' as const, label: tr('chat.thisWeek'), items: dateBucketedHistory.week },
                                    { id: 'older' as const, label: tr('chat.older'), items: dateBucketedHistory.older },
                                ].filter(s => s.items.length > 0);
                                return dateSections.map(section => (
                                    <div key={section.id} data-section={`completed-${section.id}`}>
                                        <div className="px-3 pt-1 pb-0.5 flex items-center justify-between text-[10px] leading-none font-mono uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                            <span>{section.label}</span>
                                            <span className="tabular-nums">{section.items.length}</span>
                                        </div>
                                        {section.items.map(renderEntry)}
                                    </div>
                                ));
                            })()}
                        </div>
                    )}
                </div>
            )}
        {workspaceId && !isRepoGroupWorkspaceId(workspaceId) && !searchQuery && (
            <CopilotCliSessionsSection
                client={cloneClient}
                repoId={workspaceId}
                onOpenChat={chatId => onSelectTask(chatId)}
                onImported={onRefresh}
            />
        )}
        {(visibleFilteredArchived.length > 0 || archivedSpawnedTreeGroups.length > 0) && (
            <div data-section="archived" className="-mx-2 md:-mx-4">
                <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                    <button
                        type="button"
                        className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                        onClick={() => setShowArchived(!showArchived)}
                        data-testid="archived-chats-section-toggle"
                        aria-expanded={showArchived}
                    >
                        <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
                        {tr('chat.archived2')}
                        {unseenProcessIds && (() => {
                            const count = visibleFilteredArchived.filter(t => unseenProcessIds.has(t.id)).length;
                            return count > 0 ? (
                                <span className="ml-1 text-[9px] bg-accent text-white px-1.5 py-px rounded-full" data-testid="unseen-archived-count-badge">{count}</span>
                            ) : null;
                        })()}
                    </button>
                    <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{visibleFilteredArchived.length + archivedSpawnedTreeGroups.length}</span>
                    {onMarkAllRead && unseenProcessIds && visibleFilteredArchived.some(t => unseenProcessIds.has(t.id)) && (
                        <button
                            className="text-[10px] text-accent dark:text-accent-dark hover:underline transition-colors"
                        onClick={() => onMarkAllRead(visibleFilteredArchived)}
                            data-testid="mark-all-read-archived-btn"
                        >
                            {tr('chat.markAllRead')}
                        </button>
                    )}
                </div>
                    {showArchived && (
                        <div className="flex flex-col">
                            {archivedSpawnedTreeGroups.map(entry => renderSpawnedTreeEntry(entry, activityRangeRows))}
                            {visibleFilteredArchived.map(task => renderChatListRow(task, visibleFilteredArchived, { taskStatus: 'completed' }))}
                        </div>
                    )}
            </div>
        )}
        {hasMore && onLoadMore && (
            <div className="px-4 py-2">
                <button
                    onClick={onLoadMore}
                    disabled={loadingMore}
                    className="w-full text-xs text-ink-faint dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed py-1"
                    data-testid="activity-load-more-btn"
                >
                    {loadingMore ? tr('common.loading') : tr('chat.loadMore')}
                </button>
            </div>
        )}
                </>
    );
}
