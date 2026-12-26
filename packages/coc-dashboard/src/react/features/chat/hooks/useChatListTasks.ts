/** Which tasks the chat list shows, by search, filter, tab and scope, and which of them are pinned, archived, frozen or in a tree. */

import { useMemo, useCallback } from 'react';
import { groupHistoryByPlanFile } from '../../git/history-grouping';
import { buildSpawnedTreeChatView, partitionSpawnedTreesByArchived } from '../spawned-tree-grouping';
import { isSpawnedTreeViewEnabled } from '../spawned-tree-view-state';
import { taskMatchesFilter } from '../task-type-filter';
import { compareChatRecency } from '../chatRowHelpers';
import { type ActivityScope, isAutomation, isChat, isScheduledTask, taskIdentityMatches, taskInScope, taskMatchesSearch } from '../chat-list-task-utils';
import type { ChatListPaneProps } from '../ChatListPane';

interface UseChatListTasksOptions extends Pick<ChatListPaneProps, 'running' | 'queued' | 'history' | 'activeTab' | 'unseenProcessIds'> {
    excludedTypes: Set<string>;
    searchQuery: string;
    activeScope: ActivityScope;
    processIdsWithCrons: ReadonlySet<string>;
    pinnedChatIds: Set<string> | undefined;
    archivedChatIds: Set<string> | undefined;
}

export function useChatListTasks({
    running, queued, history, activeTab, unseenProcessIds,
    excludedTypes, searchQuery, activeScope, processIdsWithCrons, pinnedChatIds, archivedChatIds,
}: UseChatListTasksOptions) {
    const filteredRunning = useMemo(() => running.filter(t => taskMatchesFilter(t, excludedTypes) && taskMatchesSearch(t, searchQuery)), [running, excludedTypes, searchQuery]);
    const filteredQueued = useMemo(
        () => queued.filter(t => t.kind === 'pause-marker' || (taskMatchesFilter(t, excludedTypes) && taskMatchesSearch(t, searchQuery))),
        [queued, excludedTypes, searchQuery],
    );
    const filteredHistory = useMemo(() => history.filter(t => taskMatchesFilter(t, excludedTypes) && taskMatchesSearch(t, searchQuery)), [history, excludedTypes, searchQuery]);

    // Tab-aware filtered arrays for empty state detection
    const isTaskItem = useCallback((t: any) => !isChat(t), []);

    /** Scope filter applied inside the Activity branch (`!activeTab`). The
     *  Chats and Tasks branches keep their existing per-tab filters intact. */
    const passesScope = useCallback((task: any): boolean => {
        if (activeTab === 'chats' || activeTab === 'tasks') return true;
        const hasCron = processIdsWithCrons.has(task.id) || processIdsWithCrons.has(task.processId);
        return taskInScope(activeScope, task, hasCron);
    }, [activeTab, activeScope, processIdsWithCrons]);

    const tabFilteredRunning = useMemo(() => {
        if (activeTab === 'chats') return filteredRunning.filter(isChat);
        if (activeTab === 'tasks') return filteredRunning.filter(isTaskItem);
        return filteredRunning.filter(passesScope);
    }, [activeTab, filteredRunning, isTaskItem, passesScope]);
    const tabFilteredQueued = useMemo(() => {
        if (activeTab === 'chats') return [];
        if (activeTab === 'tasks') return filteredQueued.filter(isTaskItem);
        return filteredQueued.filter((t: any) => t.kind === 'pause-marker' || passesScope(t));
    }, [activeTab, filteredQueued, isTaskItem, passesScope]);
    const tabFilteredHistory = useMemo(() => {
        if (activeTab === 'chats') return filteredHistory.filter(isChat);
        if (activeTab === 'tasks') return filteredHistory.filter(isTaskItem);
        return filteredHistory.filter(passesScope);
    }, [activeTab, filteredHistory, isTaskItem, passesScope]);

    // Group chats that spawned others (via `send_message`) into recursive trees by `parentProcessId`, behind a
    // default-ON toggle.
    const spawnedTreeEnabled = isSpawnedTreeViewEnabled();
    const spawnedTreeView = useMemo(() => {
        const queueTasks = tabFilteredQueued.filter((task: any) => task.kind !== 'pause-marker');
        // Individual pins render in Pinned (or Running), never inside a spawn
        // tree. Keep parent links intact so unpinning restores normal grouping.
        const treeTasks = [...tabFilteredRunning, ...queueTasks, ...tabFilteredHistory]
            .filter(task => !pinnedChatIds || !taskIdentityMatches(task, pinnedChatIds));
        return buildSpawnedTreeChatView(
            treeTasks,
            { enabled: spawnedTreeEnabled, unseenIds: unseenProcessIds },
        );
    }, [spawnedTreeEnabled, tabFilteredRunning, tabFilteredQueued, tabFilteredHistory, unseenProcessIds, pinnedChatIds]);
    const spawnedTreeGroups = spawnedTreeView.groups;

    // When a chat that is a spawned-tree node is archived, its whole subtree must leave COMPLETED and render as a
    // nested tree under ARCHIVED. Split each tree at the shallowest explicitly-archived node (display-only,
    // recomputed from `archivedChatIds` each render — no cascade write): the active remainder stays in COMPLETED, the
    // archived subtree(s) move to ARCHIVED, and a root/leaf pruned to a childless node demotes to a flat row. When
    // the flag is off `spawnedTreeGroups` is empty, so the partition is inert.
    const spawnedArchivePartition = useMemo(
        () => partitionSpawnedTreesByArchived(spawnedTreeGroups, archivedChatIds, unseenProcessIds),
        [spawnedTreeGroups, archivedChatIds, unseenProcessIds],
    );
    const activeSpawnedTreeGroups = spawnedArchivePartition.activeGroups;
    const archivedSpawnedTreeGroups = spawnedArchivePartition.archivedGroups;

    const groupedTaskIds = useMemo(() => {
        if (spawnedTreeView.hiddenIds.size === 0) return spawnedTreeView.hiddenIds;
        const ids = new Set(spawnedTreeView.hiddenIds);
        // Roots/leaves demoted to a childless node by archiving no longer render inside a tree — surface them back
        // into the flat lists so an active demoted root lands in COMPLETED and an archived demoted node lands in
        // ARCHIVED, each keyed on its own per-chat state.
        for (const task of spawnedArchivePartition.activeTasks) {
            ids.delete(task.id);
            if (typeof task.processId === 'string') ids.delete(task.processId);
        }
        for (const task of spawnedArchivePartition.archivedTasks) {
            ids.delete(task.id);
            if (typeof task.processId === 'string') ids.delete(task.processId);
        }
        return ids;
    }, [spawnedTreeView, spawnedArchivePartition]);

    const visibleTabFilteredRunning = useMemo(
        () => tabFilteredRunning.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [tabFilteredRunning, groupedTaskIds],
    );

    const visibleTabFilteredQueued = useMemo(
        () => tabFilteredQueued.filter((task: any) => task.kind === 'pause-marker' || !taskIdentityMatches(task, groupedTaskIds)),
        [tabFilteredQueued, groupedTaskIds],
    );

    /** Frozen tasks get their own "Frozen Tasks" section; the Queued section
     *  keeps pause markers and the tasks that will actually run next. */
    const { activeQueued, frozenQueued } = useMemo(() => {
        const active: any[] = [];
        const frozen: any[] = [];
        for (const item of visibleTabFilteredQueued) {
            if (item.kind !== 'pause-marker' && item.frozen) frozen.push(item);
            else active.push(item);
        }
        return { activeQueued: active, frozenQueued: frozen };
    }, [visibleTabFilteredQueued]);

    /** Source-bucketed counts for the scope segmented control. Counts come
     *  from the unfiltered task lists so the chips stay meaningful regardless
     *  of which scope the user is currently viewing. */
    const scopeCounts = useMemo(() => {
        const liveQueue = queued.filter((t: any) => t.kind !== 'pause-marker');
        const allRaw = [...running, ...liveQueue, ...history];
        const all = allRaw.filter((task: any) => !taskIdentityMatches(task, groupedTaskIds));
        let chat = activeSpawnedTreeGroups.length + archivedSpawnedTreeGroups.length;
        let auto = 0;
        for (const t of all) {
            // Scheduled runs are pulled out of Chats/Automations and shown under
            // the "Scheduled" scope instead, so exclude them from those counts.
            if (isScheduledTask(t)) continue;
            if (isChat(t)) chat++;
            else if (isAutomation(t)) auto++;
        }
        // "Scheduled" scope (internal id `loops`) = scheduled runs ∪ chats with a
        // `/cron`. A task that is BOTH is counted once via the single guard.
        let loops = 0;
        let hasScheduledRuns = false;
        for (const t of allRaw) {
            const scheduled = isScheduledTask(t);
            if (scheduled) hasScheduledRuns = true;
            if (scheduled || processIdsWithCrons.has(t.id) || processIdsWithCrons.has(t.processId)) loops++;
        }
        return { chat, auto, loops, all: all.length + activeSpawnedTreeGroups.length + archivedSpawnedTreeGroups.length, hasScheduledRuns };
    }, [running, queued, history, processIdsWithCrons, groupedTaskIds, activeSpawnedTreeGroups.length, archivedSpawnedTreeGroups.length]);

    // Separate archived from non-archived history (uses tab-filtered history for proper exclusions)
    const { activeHistory, filteredArchived } = useMemo(() => {
        const base = tabFilteredHistory;
        if (!archivedChatIds || archivedChatIds.size === 0) {
            return { activeHistory: base, filteredArchived: [] };
        }
        const active: any[] = [];
        const archived: any[] = [];
        for (const task of base) {
            if (archivedChatIds.has(task.id)) archived.push(task);
            else active.push(task);
        }
        return { activeHistory: active, filteredArchived: archived };
    }, [tabFilteredHistory, archivedChatIds]);

    // Split active history into pinned and non-pinned, preserving pin order
    const { filteredPinned, filteredUnpinned } = useMemo(() => {
        if (!pinnedChatIds || pinnedChatIds.size === 0) {
            return { filteredPinned: [], filteredUnpinned: activeHistory };
        }
        const pinned: any[] = [];
        const unpinned: any[] = [];
        const historyById = new Map(activeHistory.map((t: any) => [t.id, t]));
        // Preserve pin order (newest pinned first)
        for (const id of pinnedChatIds) {
            const task = historyById.get(id);
            if (task) pinned.push(task);
        }
        for (const task of activeHistory) {
            if (!pinnedChatIds.has(task.id)) unpinned.push(task);
        }
        return { filteredPinned: pinned, filteredUnpinned: unpinned };
    }, [activeHistory, pinnedChatIds]);

    const visibleFilteredPinned = useMemo(
        () => filteredPinned.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [filteredPinned, groupedTaskIds],
    );

    const visibleFilteredUnpinned = useMemo(
        () => filteredUnpinned.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [filteredUnpinned, groupedTaskIds],
    );

    const visibleFilteredArchived = useMemo(
        () => filteredArchived.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [filteredArchived, groupedTaskIds],
    );

    // Chats tab: merge running chats + history chats into a single time-sorted list
    const chatAllItems = useMemo(() => {
        if (activeTab !== 'chats') return { pinned: [] as any[], unpinned: [] as any[], archived: [] as any[] };
        const runningChats = filteredRunning.filter(isChat);
        const historyChats = filteredHistory.filter(isChat);
        const all = [...runningChats, ...historyChats];
        // Deduplicate by processId — running tasks take priority
        const seenProcessIds = new Set<string>();
        const deduped = all.filter(t => {
            if (taskIdentityMatches(t, groupedTaskIds)) return false;
            const key = t.processId || t.payload?.processId || t.id;
            if (seenProcessIds.has(key)) return false;
            seenProcessIds.add(key);
            return true;
        });
        deduped.sort(compareChatRecency);
        const pinned: any[] = [];
        const unpinned: any[] = [];
        const archived: any[] = [];
        const pinnedById = new Map<string, any>();
        for (const t of deduped) {
            if (archivedChatIds?.has(t.id)) { archived.push(t); continue; }
            if (pinnedChatIds?.has(t.id)) { pinnedById.set(t.id, t); continue; }
            unpinned.push(t);
        }
        if (pinnedChatIds) {
            for (const id of pinnedChatIds) {
                const t = pinnedById.get(id);
                if (t) pinned.push(t);
            }
        }
        return { pinned, unpinned, archived };
    }, [activeTab, filteredRunning, filteredHistory, pinnedChatIds, archivedChatIds, groupedTaskIds]);

    const groupedUnpinned = useMemo(
        () => groupHistoryByPlanFile(visibleFilteredUnpinned, unseenProcessIds),
        [visibleFilteredUnpinned, unseenProcessIds],
    );

    return {
        tabFilteredRunning, tabFilteredQueued, visibleTabFilteredRunning, visibleTabFilteredQueued, activeQueued, frozenQueued,
        activeSpawnedTreeGroups, archivedSpawnedTreeGroups, groupedTaskIds, scopeCounts,
        visibleFilteredPinned, visibleFilteredUnpinned, visibleFilteredArchived, chatAllItems, groupedUnpinned,
    };
}

export type ChatListTasks = ReturnType<typeof useChatListTasks>;
