/** The rows of the chat list: tasks grouped into Ralph sessions, trees, folders and time ranges, and the ids a range selection covers. */

import { useState, useMemo, useCallback } from 'react';
import { groupHistoryByPlanFile, type HistoryGroup } from '../../git/history-grouping';
import { groupByRalphSession, type RalphHistoryEntry, type RalphSession } from '../ralph-session-grouping';
import { useTaskGroupExpansion } from '../task-group-expansion';
import { isSpawnedTreeEntry, type SpawnedTreeEntry } from '../spawned-tree-grouping';
import { loadCollapsedSpawnedRootIds, toggleCollapsedSpawnedRoot } from '../spawned-tree-view-state';
import { mergePinnedEntries, partitionPinnedGroups, type PinnedGroupEntry } from '../group-pinning';
import { isRalphEnabled } from '../../../utils/config';
import { getListModeConfig } from '../list-mode-config';
import { buildChatFolderRows, buildFolderMemberCounts, buildGroupFolderIndex, buildSearchChatFolderRows, groupEntriesByFolder, partitionFiledEntries, type ChatFolderRow } from '../chat-folder-tree';
import { taskMatchesFilter } from '../task-type-filter';
import type { ChatFolder, ProcessGroupPin } from '@plusplusoneplusplus/coc-shared/coc';
import { isChat, taskIdentityMatches, taskMatchesSearch } from '../chat-list-task-utils';
import { addHistoryRangeRowSelectionIds, buildHistoryRangeRows, getEntryChildTasks, resolveListEntryTimestamp } from '../chat-list-history-range';
import type { ChatListPaneProps } from '../ChatListPane';
import type { ChatListTasks } from './useChatListTasks';

/** The status chip picked on the Chats tab. */
export type ChatListFilter = 'all' | 'running' | 'failed';

interface UseChatListGroupsOptions extends Pick<ChatListPaneProps, 'running' | 'history' | 'activeTab' | 'workspaceId' | 'unseenProcessIds'> {
    tasks: ChatListTasks;
    groupPins: ProcessGroupPin[];
    excludedTypes: Set<string>;
    /** Text of the search; while it is set, folders flatten. */
    searchQuery: string;
    chatFilter: ChatListFilter;
    pinnedChatIds: Set<string> | undefined;
    archivedChatIds: Set<string> | undefined;
    chatFolders: ChatFolder[];
    folderIdByProcess: ReadonlyMap<string, string>;
    groupFolderMap: ReadonlyMap<string, string>;
    collapsedFolderIds: Set<string>;
}

export function useChatListGroups({
    running, history, activeTab, workspaceId, unseenProcessIds,
    tasks, groupPins, excludedTypes, searchQuery, chatFilter, pinnedChatIds, archivedChatIds,
    chatFolders, folderIdByProcess, groupFolderMap, collapsedFolderIds,
}: UseChatListGroupsOptions) {
    const {
        activeSpawnedTreeGroups, archivedSpawnedTreeGroups, groupedTaskIds, visibleTabFilteredRunning,
        visibleFilteredPinned, visibleFilteredUnpinned, chatAllItems, groupedUnpinned,
    } = tasks;

    /** Resolved list-mode config for the active tab — drives ralph/plan grouping
     *  in the Activity branch. The Chats branch still uses its own `chatGroups`
     *  pipeline below, so this config is currently consumed only by
     *  {@link dateBucketedHistory} and the Activity render branch. */
    const listModeConfig = useMemo(() => getListModeConfig(activeTab), [activeTab]);

    const activityRalphGrouping = useMemo(() => {
        if (!listModeConfig.enableRalphGrouping || !isRalphEnabled()) {
            return {
                pinnedRalphGroups: [] as Array<PinnedGroupEntry<RalphSession>>,
                unpinnedRalphGroups: [] as RalphSession[],
                nonRalphEntries: visibleFilteredUnpinned,
            };
        }
        const ralphEntries = groupByRalphSession(visibleFilteredUnpinned, unseenProcessIds);
        const ralphSessions = ralphEntries.filter((entry: any) => entry.kind === 'ralph-session') as RalphSession[];
        const nonRalphEntries = ralphEntries.filter((entry: any) => entry.kind !== 'ralph-session');
        const { pinnedGroups, unpinnedGroups } = partitionPinnedGroups(ralphSessions, groupPins);
        return {
            pinnedRalphGroups: pinnedGroups,
            unpinnedRalphGroups: unpinnedGroups,
            nonRalphEntries,
        };
    }, [listModeConfig.enableRalphGrouping, visibleFilteredUnpinned, unseenProcessIds, groupPins]);

    const pinnedActivityEntries = useMemo(
        () => mergePinnedEntries(visibleFilteredPinned, [
            ...activityRalphGrouping.pinnedRalphGroups,
                    ]),
        [visibleFilteredPinned, activityRalphGrouping.pinnedRalphGroups],
    );

    const pinnedActivityMarkReadTasks = useMemo(
        () => pinnedActivityEntries.flatMap(getEntryChildTasks),
        [pinnedActivityEntries],
    );

    /**
     * Bucket the completed-history entries (ralph sessions + plan-file groups
     * + standalone tasks) into Today / This week / Older time windows so the
     * activity tab matches the activity-compact reference UI. The bucketing is
     * purely visual — the underlying entries (and their plan-file children) are
     * unchanged.
     *
     * Precedence: when a ralph iteration also has a `planFilePath`, the ralph
     * session wins. We split filteredUnpinned via {@link groupByRalphSession}
     * first, then plan-group only the non-ralph residuals.
     */
    const rawDateBucketedHistory = useMemo(() => {
        // Resolve the sort timestamp for any entry kind. ralph-session and plan-file group entries carry a
        // precomputed timestamp (already phase-aware for ralph — completed sessions use end-time, not lastActivityAt;
        // see ralph-session-grouping.ts). Standalone tasks fall back to the activity-aware chain.
        let entries: Array<HistoryGroup | RalphSession | (any & { kind?: undefined })>;
        if (listModeConfig.enableRalphGrouping && isRalphEnabled()) {
            const planned = listModeConfig.enablePlanGrouping
                ? groupHistoryByPlanFile(activityRalphGrouping.nonRalphEntries, unseenProcessIds)
                : activityRalphGrouping.nonRalphEntries;
            // Merge ralph sessions and plan-file groups, then sort by their resolved timestamp descending. Without
            // this sort, ralph sessions would always cluster at the top regardless of recency, even after
            // lastActivityAt drift was fixed in ralph-session-grouping.
            entries = [...activeSpawnedTreeGroups, ...activityRalphGrouping.unpinnedRalphGroups, ...planned].sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a)) as any;
        } else {
            entries = [...activeSpawnedTreeGroups, ...groupedUnpinned].sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a)) as any;
        }
        const today: typeof entries = [];
        const week: typeof entries = [];
        const older: typeof entries = [];
        const nowMs = Date.now();
        for (const entry of entries) {
            const time = resolveListEntryTimestamp(entry);
            const ageH = time ? (nowMs - time) / 3600000 : Infinity;
            if (ageH < 24) today.push(entry);
            else if (ageH < 24 * 7) week.push(entry);
            else older.push(entry);
        }
        return { today, week, older };
    }, [groupedUnpinned, activeSpawnedTreeGroups, listModeConfig, unseenProcessIds, activityRalphGrouping]);

    /**
     * Which of the currently rendered group rows are filed, and which chats live inside them. Built from the group
     * entries themselves rather than from the bucketed output, so one index serves both the Activity and the Chats
     * pipelines — a group's key is the same whichever pipeline built the row. Groups absent from this render are not
     * indexed, so a stale server assignment cannot inflate a folder's count badge.
     */
    const groupFolderIndex = useMemo(() => buildGroupFolderIndex([
        ...activeSpawnedTreeGroups,
        ...archivedSpawnedTreeGroups,
        ...activityRalphGrouping.pinnedRalphGroups,
        ...activityRalphGrouping.unpinnedRalphGroups,
    ], groupFolderMap), [
        activeSpawnedTreeGroups,
        archivedSpawnedTreeGroups, activityRalphGrouping, groupFolderMap,
    ]);

    // Archived members are excluded so a folder whose chats are all archived reads as "empty everywhere" and stays on
    // screen at count 0, rather than as "has members, none on this tab" — which would hide it.
    const folderMemberCounts = useMemo(
        () => buildFolderMemberCounts(folderIdByProcess, archivedChatIds, groupFolderIndex),
        [folderIdByProcess, archivedChatIds, groupFolderIndex],
    );

    /** Ids of rows currently running, for the folder row's live-run dot. */
    const runningRowIds = useMemo(() => new Set<string>(running.map((r: any) => r.id)), [running]);

    /** True when a text search is narrowing the list and folders must flatten. */
    const folderSearchQuery = searchQuery;

    /**
     * Every member of every folder for the current tab, deliberately *not* filtered by the search query.
     *
     * A folder whose name matches the query renders expanded with all of its contents — that is the whole point of
     * matching on folder names — so the search path cannot reuse the query-filtered candidate lists the tree is built
     * from. The type filter, pin/archive precedence and grouped-row exclusions still apply, exactly as they do in the
     * unsearched pipelines.
     */
    const searchFolderMembersByFolder = useMemo(() => {
        if (!folderSearchQuery || chatFolders.length === 0) {return new Map<string, any[]>();}
        const known = new Set(chatFolders.map(f => f.id));
        const candidates = history
            .filter((t: any) => (activeTab === 'chats' ? isChat(t) : true))
            .filter((t: any) => taskMatchesFilter(t, excludedTypes))
            .filter((t: any) => !runningRowIds.has(t.id))
            .filter((t: any) => !(pinnedChatIds?.has(t.id) ?? false))
            .filter((t: any) => !(archivedChatIds?.has(t.id) ?? false))
            .filter((t: any) => !taskIdentityMatches(t, groupedTaskIds))
            .sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a));
        return groupEntriesByFolder(candidates, folderIdByProcess, known, groupFolderIndex);
    }, [folderSearchQuery, chatFolders, history, activeTab, excludedTypes, runningRowIds, pinnedChatIds, archivedChatIds, groupedTaskIds, folderIdByProcess, groupFolderIndex]);

    /**
     * Folder rows for the Activity / Tasks surfaces, derived from the *unfiled* date-bucket candidates. Folder
     * membership is computed first so the date buckets below can drop exactly the rows the folder section adopted — a
     * row is never in both places, and never in neither.
     */
    const activityFolderRows = useMemo<ChatFolderRow[]>(() => {
        if (chatFolders.length === 0) {return [];}
        // While searching, the tree flattens: only name-matched folders survive, and every other folder's matching
        // members fall back into the date buckets, which happens for free because the visible-folder-id set below is
        // derived from these rows.
        if (folderSearchQuery) {
            return buildSearchChatFolderRows({
                folders: chatFolders,
                query: folderSearchQuery,
                matches: taskMatchesSearch,
                membersByFolder: searchFolderMembersByFolder,
                folderMemberCounts,
                runningIds: runningRowIds,
            });
        }
        return buildChatFolderRows({
            folders: chatFolders,
            entries: [
                ...rawDateBucketedHistory.today,
                ...rawDateBucketedHistory.week,
                ...rawDateBucketedHistory.older,
            ],
            folderIdByProcess,
            groupIndex: groupFolderIndex,
            folderMemberCounts,
            collapsedIds: collapsedFolderIds,
            runningIds: runningRowIds,
        });
    }, [chatFolders, folderSearchQuery, searchFolderMembersByFolder, rawDateBucketedHistory, folderIdByProcess, groupFolderIndex, folderMemberCounts, collapsedFolderIds, runningRowIds]);

    const activityVisibleFolderIds = useMemo(
        () => new Set(activityFolderRows.map(row => row.folder.id)),
        [activityFolderRows],
    );

    const dateBucketedHistory = useMemo(() => {
        if (activityVisibleFolderIds.size === 0) {return rawDateBucketedHistory;}
        return {
            today: partitionFiledEntries(rawDateBucketedHistory.today, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex).unfiled,
            week: partitionFiledEntries(rawDateBucketedHistory.week, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex).unfiled,
            older: partitionFiledEntries(rawDateBucketedHistory.older, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex).unfiled,
        };
    }, [rawDateBucketedHistory, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex]);

    const activityCompletedEntries = useMemo(
        () => [
            ...dateBucketedHistory.today,
            ...dateBucketedHistory.week,
            ...dateBucketedHistory.older,
        ],
        [dateBucketedHistory],
    );

    const activityCompletedMarkReadTasks = useMemo(
        () => activityCompletedEntries.flatMap(getEntryChildTasks),
        [activityCompletedEntries],
    );

    // Time-bucketed groups for the redesigned chats tab. Splits the chats list into Running / Pinned / Today / This
    // Week / Older (and a separate Archived bucket).
    const rawChatGroups = useMemo(() => {
        if (activeTab !== 'chats') return null;

        const runningIdSet = new Set(running.map((r: any) => r.id));
        const isRunningTask = (t: any) => runningIdSet.has(t.id);

        const passesFilter = (t: any): boolean => {
            if (chatFilter === 'all') return true;
            if (chatFilter === 'running') return isRunningTask(t);
            if (chatFilter === 'failed') return t.status === 'failed';
            return true;
        };

        const allActive = chatAllItems.pinned.concat(chatAllItems.unpinned);
        const runningChats = allActive.filter(t => isRunningTask(t) && passesFilter(t));
        const pinnedChats = chatAllItems.pinned.filter(t => !isRunningTask(t) && passesFilter(t));
        const recentNonRunning = chatAllItems.unpinned.filter(t => !isRunningTask(t) && passesFilter(t));
        const archivedChats = chatAllItems.archived.filter(passesFilter);

        const recentRalphEntries = isRalphEnabled()
            ? groupByRalphSession(recentNonRunning, unseenProcessIds)
            : recentNonRunning;
        const recentRalphSessions = recentRalphEntries.filter((entry: any) => entry.kind === 'ralph-session') as RalphSession[];
        const recentNonRalph = recentRalphEntries.filter((entry: any) => entry.kind !== 'ralph-session');
        const {
            pinnedGroups: pinnedRalphGroups,
            unpinnedGroups: unpinnedRalphGroups,
        } = partitionPinnedGroups(recentRalphSessions, groupPins);
        const pinnedChatsAndGroups = mergePinnedEntries(pinnedChats, [
            ...pinnedRalphGroups,
                    ]);

        const today: Array<any | RalphSession | SpawnedTreeEntry> = [];
        const week: Array<any | RalphSession | SpawnedTreeEntry> = [];
        const older: Array<any | RalphSession | SpawnedTreeEntry> = [];
        const nowMs = Date.now();
        for (const t of [...recentNonRalph, ...unpinnedRalphGroups, ...activeSpawnedTreeGroups]) {
            const time = resolveListEntryTimestamp(t);
            const ageH = time ? (nowMs - time) / 3600000 : Infinity;
            if (ageH < 24) today.push(t);
            else if (ageH < 24 * 7) week.push(t);
            else older.push(t);
        }

        const counts = {
            all: allActive.length + activeSpawnedTreeGroups.length,
            running: allActive.filter(isRunningTask).length,
            failed: allActive.filter(t => t.status === 'failed').length,
        };

        // Flat list across visible sections, used for shift-click range selection
        const flatVisible = [...runningChats, ...pinnedChatsAndGroups, ...today, ...week, ...older];

        return {
            runningChats: [...runningChats],
            pinnedChats: pinnedChatsAndGroups,
            today,
            week,
            older,
            archivedChats,
            archivedSpawnedTrees: archivedSpawnedTreeGroups,
            counts,
            flatVisible,
        };
    }, [activeTab, running, chatAllItems, chatFilter, activeSpawnedTreeGroups, archivedSpawnedTreeGroups, groupPins, unseenProcessIds]);

    /**
     * Folder rows for the Chats surface. Same shape as the Activity path — one builder, one set of rules; only the
     * candidate list differs, which is what makes the count badge tab-filtered by construction.
     */
    const chatFolderRows = useMemo<ChatFolderRow[]>(() => {
        if (chatFolders.length === 0 || !rawChatGroups) {return [];}
        if (folderSearchQuery) {
            return buildSearchChatFolderRows({
                folders: chatFolders,
                query: folderSearchQuery,
                matches: taskMatchesSearch,
                membersByFolder: searchFolderMembersByFolder,
                folderMemberCounts,
                runningIds: runningRowIds,
            });
        }
        return buildChatFolderRows({
            folders: chatFolders,
            entries: [...rawChatGroups.today, ...rawChatGroups.week, ...rawChatGroups.older],
            folderIdByProcess,
            groupIndex: groupFolderIndex,
            folderMemberCounts,
            collapsedIds: collapsedFolderIds,
            runningIds: runningRowIds,
        });
    }, [chatFolders, folderSearchQuery, searchFolderMembersByFolder, rawChatGroups, folderIdByProcess, groupFolderIndex, folderMemberCounts, collapsedFolderIds, runningRowIds]);

    const chatVisibleFolderIds = useMemo(
        () => new Set(chatFolderRows.map(row => row.folder.id)),
        [chatFolderRows],
    );

    const chatGroups = useMemo(() => {
        if (!rawChatGroups || chatVisibleFolderIds.size === 0) {return rawChatGroups;}
        const today = partitionFiledEntries(rawChatGroups.today, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex).unfiled;
        const week = partitionFiledEntries(rawChatGroups.week, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex).unfiled;
        const older = partitionFiledEntries(rawChatGroups.older, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex).unfiled;
        return {
            ...rawChatGroups,
            today,
            week,
            older,
            // Folder members are still visible rows: they belong in the flat list so shift-click spans them, and so a
            // list whose every chat is filed does not fall through to the "no chat sessions yet" state.
            flatVisible: [
                ...rawChatGroups.runningChats,
                ...rawChatGroups.pinnedChats,
                ...chatFolderRows.filter(row => !row.collapsed).flatMap(row => row.members),
                ...today,
                ...week,
                ...older,
            ],
        };
    }, [rawChatGroups, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex, chatFolderRows]);

    /** Folder members in section order — shift-click spans them like any chat row. */
    const visibleFolderMemberRows = useMemo(
        () => (activeTab === 'chats' ? chatFolderRows : activityFolderRows)
            .filter(row => !row.collapsed)
            .flatMap(row => row.members),
        [activeTab, chatFolderRows, activityFolderRows],
    );

    const applyRalphGrouping = useCallback((items: any[]): Array<RalphHistoryEntry | SpawnedTreeEntry> => {
        const spawnedTreeEntries = items.filter(isSpawnedTreeEntry);
        const nonWorkflowGroups = items.filter(entry => entry.kind !== 'spawned-tree');
        const grouped = isRalphEnabled() ? groupByRalphSession(nonWorkflowGroups, unseenProcessIds) : nonWorkflowGroups;
        return [...grouped, ...spawnedTreeEntries].sort((a, b) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a));
    }, [unseenProcessIds]);

    const todayGrouped = useMemo(
        () => chatGroups ? applyRalphGrouping(chatGroups.today) : [],
        [chatGroups, applyRalphGrouping],
    );
    const weekGrouped = useMemo(
        () => chatGroups ? applyRalphGrouping(chatGroups.week) : [],
        [chatGroups, applyRalphGrouping],
    );
    const olderGrouped = useMemo(
        () => chatGroups ? applyRalphGrouping(chatGroups.older) : [],
        [chatGroups, applyRalphGrouping],
    );

    // Workspace-scoped expand/collapse for all task-group kinds (Ralph sessions, ...) lives in one keyed state.
    const taskGroupExpansion = useTaskGroupExpansion(workspaceId);
    const expandedRalphSessionIds = taskGroupExpansion.expandedIds('ralph');
    const toggleTaskGroup = taskGroupExpansion.toggle;
    const toggleRalphSession = useCallback((sessionId: string) => toggleTaskGroup('ralph', sessionId), [toggleTaskGroup]);

    // Per-root collapse state for spawned-conversation trees. Seeded from localStorage so a collapsed root survives
    // reload; default expanded for roots the user has never touched. Keyed globally by root process id (unique), so
    // unlike the workflow-group expand state it is not reset per workspace.
    const [collapsedSpawnedIds, setCollapsedSpawnedIds] = useState<Set<string>>(() => loadCollapsedSpawnedRootIds());
    const toggleSpawnedCollapsed = useCallback((nodeId: string) => {
        setCollapsedSpawnedIds(prev => toggleCollapsedSpawnedRoot(prev, nodeId));
    }, []);

    const activityRunningEntries = useMemo<Array<any>>(
        () => [...visibleTabFilteredRunning],
        [visibleTabFilteredRunning],
    );

    const chatRangeRows = useMemo(
        () => chatGroups
            ? buildHistoryRangeRows(
                [
                    ...chatGroups.runningChats,
                    ...chatGroups.pinnedChats,
                    ...visibleFolderMemberRows,
                    ...todayGrouped,
                    ...weekGrouped,
                    ...olderGrouped,
                ],
                expandedRalphSessionIds,
                collapsedSpawnedIds,
            )
            : [],
        [chatGroups, visibleFolderMemberRows, todayGrouped, weekGrouped, olderGrouped, expandedRalphSessionIds, collapsedSpawnedIds],
    );

    const activityRangeRows = useMemo(
        () => buildHistoryRangeRows(
            [
                ...activityRunningEntries,
                ...pinnedActivityEntries,
                ...visibleFolderMemberRows,
                ...dateBucketedHistory.today,
                ...dateBucketedHistory.week,
                ...dateBucketedHistory.older,
            ],
            expandedRalphSessionIds,
            collapsedSpawnedIds,
        ),
        [activityRunningEntries, pinnedActivityEntries, visibleFolderMemberRows, dateBucketedHistory, expandedRalphSessionIds, collapsedSpawnedIds],
    );

    const visibleHistoryRangeRows = activeTab === 'chats' ? chatRangeRows : activityRangeRows;

    const visibleHistorySelectionIds = useMemo(() => {
        const ids = new Set<string>();
        for (const row of visibleHistoryRangeRows) {
            addHistoryRangeRowSelectionIds(row, ids);
        }
        return ids;
    }, [visibleHistoryRangeRows]);

    return {
        folderSearchQuery, groupFolderIndex, activityFolderRows, chatFolderRows,
        activityRunningEntries, pinnedActivityEntries, pinnedActivityMarkReadTasks,
        dateBucketedHistory, activityCompletedEntries, activityCompletedMarkReadTasks,
        chatGroups, todayGrouped, weekGrouped, olderGrouped,
        expandedRalphSessionIds, toggleRalphSession, collapsedSpawnedIds, toggleSpawnedCollapsed,
        chatRangeRows, activityRangeRows, visibleHistorySelectionIds,
    };
}

export type ChatListGroups = ReturnType<typeof useChatListGroups>;
