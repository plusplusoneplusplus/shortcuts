/** The chat list's rows that hold other rows: Ralph sessions, trees, folders and pinned entries. */

import React, { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react';
import { cn } from '../../../ui';
import type { RalphSession } from '../ralph-session-grouping';
import { RalphSessionRow } from '../RalphSessionRow';
import type { SpawnedTreeEntry } from '../spawned-tree-grouping';
import { SpawnedTreeRow } from '../SpawnedTreeRow';
import { isPinnedGroupEntry, type PinnedListEntry } from '../group-pinning';
import { ChatFolderSection } from '../ChatFolderSection';
import { pinnedEntryKey } from '../pinned-reorder-drag';
import type { ChatFolderRow } from '../chat-folder-tree';
import { createRalphSessionContextDragPayload } from '../sessionContextDrag';
import type { ProcessGroupPinType } from '@plusplusoneplusplus/coc-shared/coc';
import { type HistoryRangeInput, getRalphSessionRangeId, getRalphSessionSubIds, resolveGroupSelectionState } from '../chat-list-history-range';
import type { ChatListContextMenuState, GroupPinMenuTarget } from '../chat-list-context-menu';
import { tr } from '../../../../i18n';
import type { ChatListPaneProps } from '../ChatListPane';
import type { UseChatFolderDragDropResult } from './useChatFolderDragDrop';
import type { ChatListFolders } from './useChatListFolders';
import type { ChatListGroups } from './useChatListGroups';
import type { RenderChatListRow } from './useChatListRow';
import type { ChatListRowDrag } from './useChatListRowDrag';
import type { ChatListSelection } from './useChatListSelection';
import type { ChatListTasks } from './useChatListTasks';
import type { UsePinnedReorderDragDropResult } from './usePinnedReorderDragDrop';

interface UseChatListRowGroupsOptions extends Pick<ChatListPaneProps,
    'workspaceId' | 'selectedTaskId' | 'selectedRalphSessionId' | 'now' | 'unseenProcessIds' | 'isMobile' | 'onSelectTask' | 'onSelectRalphSession' | 'onSetGroupPin'> {
    renderChatListRow: RenderChatListRow;
    tasks: ChatListTasks;
    groups: ChatListGroups;
    folders: ChatListFolders;
    folderDnd: UseChatFolderDragDropResult;
    pinnedDnd: UsePinnedReorderDragDropResult;
    drag: ChatListRowDrag;
    selection: ChatListSelection;
    selectedHistoryIds: Set<string>;
    setSelectedHistoryIds: Dispatch<SetStateAction<Set<string>>>;
    setContextMenu: Dispatch<SetStateAction<ChatListContextMenuState | null>>;
    isGroupPinned: (type: ProcessGroupPinType, groupId: string) => boolean;
    setGroupPinned: (type: ProcessGroupPinType, groupId: string, pinned: boolean) => void;
}

export function useChatListRowGroups({
    workspaceId, selectedTaskId, selectedRalphSessionId, now, unseenProcessIds, isMobile, onSelectTask, onSelectRalphSession, onSetGroupPin,
    renderChatListRow, tasks, groups, folders, folderDnd, pinnedDnd, drag, selection,
    selectedHistoryIds, setSelectedHistoryIds, setContextMenu, isGroupPinned, setGroupPinned,
}: UseChatListRowGroupsOptions) {
    const { tabFilteredRunning, tabFilteredQueued } = tasks;
    const { folderSearchQuery, activityRangeRows, expandedRalphSessionIds, toggleRalphSession, collapsedSpawnedIds, toggleSpawnedCollapsed } = groups;
    const {
        chatFolders, showFolders, setShowFolders, toggleFolderCollapsed, collapseAllFolders, openFolderMenu, chatFolderMutations,
        handleCommitFolderCreate, handleCancelFolderCreate, isDuplicateFolderName,
    } = folders;
    const { buildGroupRowDragProps } = drag;
    const { groupLongPress, groupLongPressTargetRef, handleHistoryGroupClick } = selection;

    const getGroupedChildTaskStatus = useCallback((task: any): 'running' | 'queued' | 'completed' => {
        if (tabFilteredRunning.some(candidate => candidate.id === task.id || candidate.processId === task.id || candidate.id === task.processId || candidate.processId === task.processId)) {
            return 'running';
        }
        if (tabFilteredQueued.some((candidate: any) => candidate.id === task.id || candidate.processId === task.id || candidate.id === task.processId || candidate.processId === task.processId)) {
            return 'queued';
        }
        return 'completed';
    }, [tabFilteredRunning, tabFilteredQueued]);

    const renderRalphSessionGroup = useCallback((session: RalphSession, listForRange: HistoryRangeInput[], insideFolder = false) => {
        const ralphSubIds = getRalphSessionSubIds(session);
        const { isFullySelected: isRalphRangeSelected, isPartiallySelected: isRalphPartiallySelected } =
            resolveGroupSelectionState(ralphSubIds, selectedHistoryIds);
        const isPinned = isPinnedGroupEntry(session) || isGroupPinned('ralph-session', session.sessionId);
        const groupPin: GroupPinMenuTarget = {
            type: 'ralph-session',
            groupId: session.sessionId,
            isPinned,
            label: tr('chat.ralphSession'),
        };
        const ralphSessionContextPayload = createRalphSessionContextDragPayload(session, { activeWorkspaceId: workspaceId });
        // Rides the SAME gesture as the session-context drag, written second so its wider `effectAllowed` wins — a
        // composer still gets 'copy', a folder row gets 'move'.
        const ralphDragProps = buildGroupRowDragProps({ type: 'ralph-session', groupId: session.sessionId }, ralphSubIds);
        const openContextMenu = (x: number, y: number) => {
            const ids = [session.grillingProcess?.id, ...session.iterations.map((i: any) => i.id)].filter(Boolean) as string[];
            setSelectedHistoryIds(new Set(ids));
            setContextMenu({
                x,
                y,
                taskId: ids[0] ?? session.sessionId,
                taskStatus: 'completed',
                bulkIds: ids,
                ralphSession: session,
                groupPin,
                groupFolder: { type: 'ralph-session', groupId: session.sessionId },
            });
        };
        return (
            <RalphSessionRow
                key={`${workspaceId ?? '__all'}:${session.sessionId}`}
                session={session}
                selectedTaskId={selectedTaskId}
                selectedSessionId={selectedRalphSessionId}
                isRangeSelected={isRalphRangeSelected}
                isPartiallySelected={isRalphPartiallySelected}
                expanded={expandedRalphSessionIds.has(session.sessionId)}
                onToggleExpanded={() => toggleRalphSession(session.sessionId)}
                now={now}
                unseenProcessIds={unseenProcessIds}
                onSelectTask={onSelectTask}
                onSelectSession={(_sessionId, e) => handleHistoryGroupClick(
                    e,
                    getRalphSessionRangeId(session.sessionId),
                    listForRange,
                    () => {
                        if (onSelectRalphSession) onSelectRalphSession(session.sessionId);
                        else toggleRalphSession(session.sessionId);
                    },
                )}
                isPinned={isPinned}
                onTogglePin={onSetGroupPin ? () => setGroupPinned('ralph-session', session.sessionId, !isPinned) : undefined}
                onMoreActions={onSetGroupPin ? e => openContextMenu(e.clientX, e.clientY) : undefined}
                sessionContextPayload={ralphSessionContextPayload}
                onFolderMoveDragStart={ralphDragProps.onDragStart}
                onDragEnd={ralphDragProps.onDragEnd}
                onContextMenu={e => {
                    if (e.shiftKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY);
                }}
                onTouchStart={e => {
                    groupLongPressTargetRef.current = {
                        taskId: ralphSubIds[0] ?? session.sessionId,
                        bulkIds: ralphSubIds,
                        ralphSession: session,
                        groupPin,
                        groupFolder: { type: 'ralph-session', groupId: session.sessionId },
                    };
                    groupLongPress.onTouchStart(e);
                }}
                onTouchEnd={groupLongPress.onTouchEnd}
                onTouchMove={groupLongPress.onTouchMove}
                renderTaskCard={(task) => renderChatListRow(task, listForRange, { isGroupChild: true, insideFolder })}
            />
        );
    }, [
        buildGroupRowDragProps,
        expandedRalphSessionIds,
        groupLongPress,
        isGroupPinned,
        now,
        onSetGroupPin,
        onSelectRalphSession,
        onSelectTask,
        renderChatListRow,
        selectedHistoryIds,
        selectedRalphSessionId,
        selectedTaskId,
        handleHistoryGroupClick,
        toggleRalphSession,
        unseenProcessIds,
        workspaceId,
        setGroupPinned,
    ]);

    const renderSpawnedTreeEntry = useCallback((entry: SpawnedTreeEntry, listForRange: HistoryRangeInput[], insideFolder = false) => {
        return (
            <SpawnedTreeRow
                key={`${workspaceId ?? '__all'}:spawned-tree:${entry.rootProcessId}`}
                entry={entry}
                collapsedIds={collapsedSpawnedIds}
                onToggleCollapsed={toggleSpawnedCollapsed}
                renderTaskCard={(task, opts) => renderChatListRow(task, listForRange, {
                    taskStatus: getGroupedChildTaskStatus(task),
                    isGroupChild: opts.isGroupChild,
                    insideFolder,
                    leadingElement: opts.leadingElement,
                    // Only the root row files the tree; a descendant keeps its own single-chat "Move to folder".
                    groupFolder: opts.isGroupChild
                        ? undefined
                        : { type: 'spawned-tree', groupId: entry.rootProcessId },
                })}
            />
        );
    }, [collapsedSpawnedIds, toggleSpawnedCollapsed, renderChatListRow, getGroupedChildTaskStatus, workspaceId]);

    /**
     * One row inside a folder. A filed *group* — a ralph session or a spawned tree — renders with its own group
     * renderer so it keeps its children nested and its header affordances, exactly as it would in a date bucket; only
     * a plain chat falls through to the flat row.
     *
     * Every branch passes `insideFolder` so no row here repeats the name of the folder it is already sitting under —
     * including a spawned-tree root, which renders at depth 0 and so is not flagged as a group child.
     */
    const renderFolderMember = useCallback((entry: any, listForRange: HistoryRangeInput[]): React.ReactNode => {
        if (entry?.kind === 'ralph-session') {return renderRalphSessionGroup(entry, listForRange, true);}
        if (entry?.kind === 'spawned-tree') {return renderSpawnedTreeEntry(entry, listForRange, true);}
        return renderChatListRow(entry, listForRange, { isGroupChild: true, insideFolder: true });
    }, [renderRalphSessionGroup, renderSpawnedTreeEntry, renderChatListRow]);

    /**
     * The Folders section, rendered from a single place for every list surface. Activity, Chats, Tasks and a repo
     * group's Workspace tab all go through this component — one renderer, not four copies of the JSX.
     */
    const renderFoldersSection = useCallback((
        rows: ChatFolderRow[],
        listForRange: HistoryRangeInput[],
    ): React.ReactNode => {
        return (
            <ChatFolderSection
                rows={rows}
                expanded={showFolders}
                onToggleSection={() => setShowFolders(prev => !prev)}
                onToggleFolder={toggleFolderCollapsed}
                renderMember={entry => renderFolderMember(entry, listForRange)}
                onOpenFolderMenu={openFolderMenu}
                creating={chatFolderMutations.creating}
                onCommitCreate={(name, color) => { void handleCommitFolderCreate(name, color); }}
                onCancelCreate={handleCancelFolderCreate}
                renamingFolderId={chatFolderMutations.renamingFolderId}
                onStartRename={chatFolderMutations.startRename}
                onCommitRename={(folderId, name) => { void chatFolderMutations.commitRename(folderId, name); }}
                onCancelRename={chatFolderMutations.cancelRename}
                isDuplicateName={isDuplicateFolderName}
                dropTarget={folderDnd.dropTarget}
                draggingFolderId={folderDnd.draggingFolderId}
                onFolderDragStart={folderDnd.handleFolderDragStart}
                onFolderDragEnd={folderDnd.handleDragEnd}
                onFolderDragOver={folderDnd.handleFolderDragOver}
                onFolderDragLeave={folderDnd.handleFolderDragLeave}
                onFolderDrop={folderDnd.handleFolderDrop}
                onNewFolder={() => { setShowFolders(true); chatFolderMutations.startCreate(); }}
                onCollapseAll={collapseAllFolders}
                collapseAllDisabled={chatFolders.length === 0}
                showWhenEmpty={!folderSearchQuery}
            />
        );
    }, [showFolders, toggleFolderCollapsed, renderFolderMember, openFolderMenu, chatFolderMutations, isDuplicateFolderName, handleCommitFolderCreate, handleCancelFolderCreate, folderDnd, collapseAllFolders, chatFolders.length, folderSearchQuery]);

    /**
     * Wrap an entry rendered in a Pinned section so it can be dragged to a new slot: the wrapper is the drag source
     * (the row's own drag bubbles into it) and the drop target, and draws the drop line and the mobile grip.
     */
    const renderPinnedReorderable = useCallback((entry: PinnedListEntry, node: React.ReactNode) => {
        const key = pinnedEntryKey(entry);
        const multiSelected = !isPinnedGroupEntry(entry) && selectedHistoryIds.size > 1 && selectedHistoryIds.has(key);
        const props = pinnedDnd.entryProps(key, { multiSelected });
        if (!props) return node;
        const dropPosition = props['data-pinned-drop'];
        return (
            <div
                key={`pinned-reorder:${key}`}
                {...props}
                className={cn('relative', props['data-pinned-dragging'] && 'opacity-50')}
            >
                {node}
                {dropPosition && (
                    <div
                        aria-hidden="true"
                        className={cn(
                            'absolute left-0 right-0 h-[2px] bg-accent dark:bg-accent-dark pointer-events-none z-[3]',
                            dropPosition === 'above' ? 'top-0' : 'bottom-0',
                        )}
                    />
                )}
                {isMobile && (
                    <span
                        role="button"
                        aria-label={tr('chat.dragToReorder')}
                        data-testid="pinned-reorder-grip"
                        className="absolute left-0 top-0 bottom-0 w-4 flex items-center justify-center text-[10px] text-[#a0a0a0] touch-none select-none z-[3]"
                        onTouchStart={pinnedDnd.gripTouchStart(key)}
                    >
                        ⋮⋮
                    </span>
                )}
            </div>
        );
    }, [pinnedDnd, selectedHistoryIds, isMobile]);

    /** One entry of a Pinned section (Chats tab or Activity). Running pins render under Running. */
    const renderPinnedEntry = useCallback((entry: PinnedListEntry, listForRange: HistoryRangeInput[]) => {
        if (isPinnedGroupEntry(entry) && entry.kind === 'ralph-session') {
            return renderPinnedReorderable(entry, renderRalphSessionGroup(entry, listForRange));
        }
        return renderPinnedReorderable(entry, renderChatListRow(entry, listForRange, { taskStatus: 'completed' }));
    }, [renderChatListRow, renderRalphSessionGroup, renderPinnedReorderable]);

    const renderPinnedActivityEntry = useCallback(
        (entry: PinnedListEntry) => renderPinnedEntry(entry, activityRangeRows),
        [renderPinnedEntry, activityRangeRows],
    );

    /** Spread onto every region a chat can be dragged out of a folder into. */
    const unfiledDropProps = useMemo(() => ({
        onDragOver: folderDnd.handleUnfiledDragOver,
        onDrop: folderDnd.handleUnfiledDrop,
        'data-drop-unfile': folderDnd.unfiledDropActive ? 'true' : undefined,
    }), [folderDnd.handleUnfiledDragOver, folderDnd.handleUnfiledDrop, folderDnd.unfiledDropActive]);

    return { unfiledDropProps, renderRalphSessionGroup, renderSpawnedTreeEntry, renderFoldersSection, renderPinnedEntry, renderPinnedActivityEntry };
}

export type ChatListRowGroups = ReturnType<typeof useChatListRowGroups>;
