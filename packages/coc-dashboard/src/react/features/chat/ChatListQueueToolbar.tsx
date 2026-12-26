/** What stays at the top of the chat list outside the Chats tab: pause banners, New chat, refresh, pausing, scope and search. */

import { Button, cn } from '../../ui';
import { ScheduledSlideSchedules } from '../schedules/ScheduledSlideSchedules';
import { useQueue } from '../../contexts/QueueContext';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import type { ActivityScope } from './chat-list-task-utils';
import { RepoGateBanner } from './RepoGateBanner';
import { useNewChatSessionDrop } from './hooks/useNewChatSessionDrop';
import { ChatListPausePill } from './ChatListPausePill';
import { ChatListScopeTabs } from './ChatListScopeTabs';
import { platformShortcutLabel } from './hooks/useChatListSectionVisibility';
import { locale, tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';
import type { ChatListPaneProps } from './ChatListPane';
import { ChatListSearchBox, type ChatListSearch } from './ChatListSearchBox';
import type { ChatListGroups } from './hooks/useChatListGroups';
import type { ChatListQueueControls } from './hooks/useChatListQueueControls';
import type { ChatListTasks } from './hooks/useChatListTasks';

interface ChatListQueueToolbarProps {
    /** Everything the list got; the pause button and this toolbar take their part. */
    pane: ChatListPaneProps;
    search: ChatListSearch;
    tasks: ChatListTasks;
    groups: ChatListGroups;
    queueControls: ChatListQueueControls;
    newChatDrop: ReturnType<typeof useNewChatSessionDrop>;
    cronEnabled: boolean;
    activeScope: ActivityScope;
    setActiveScope: (scope: ActivityScope) => void;
    quotaData: ReturnType<typeof useAgentProvidersQuota>['quotaData'];
}

export function ChatListQueueToolbar({
    pane, search, tasks, groups, queueControls, newChatDrop, cronEnabled, activeScope, setActiveScope, quotaData,
}: ChatListQueueToolbarProps) {
    const {
        repoGate, onReleaseRepoGate, repoGateReleaseLoading, isPaused, pauseReason, isPauseResumeLoading, onPauseResume,
        onSelectTask, onNewChat, onOpenDialog, isRefreshing, onRefresh, activeTab, workspaceId, searchLoading, searchTotal,
    } = pane;
    const { searchVisible, isServerSearchActive } = search;
    const { visibleTabFilteredQueued, visibleFilteredArchived, archivedSpawnedTreeGroups, scopeCounts } = tasks;
    const { activityRunningEntries, pinnedActivityEntries, activityCompletedEntries } = groups;
    const { queuePauseRemaining, queuePauseResumeTime, isAdmitting } = queueControls;
    const {
        newChatDropActive, resetNewChatDropState,
        handleNewChatDragEnter, handleNewChatDragOver, handleNewChatDragLeave, handleNewChatDrop,
    } = newChatDrop;
    const { isTaskSubmitting } = useQueue().state;
    const newChatKbdLabel = platformShortcutLabel('N');

    return (
        <div
            className="scheduler-delay-toolbar sticky top-0 z-10 -mx-2 md:-mx-4 px-2 md:px-4 py-1.5 md:py-2 flex flex-col gap-2 md:gap-3 border-b border-line dark:border-line-dark bg-white/[0.98] dark:bg-page-dark/[0.98] backdrop-blur-md backdrop-saturate-150"
            data-testid="chat-list-fixed-header"
        >
        {repoGate && (
            <RepoGateBanner gate={repoGate} onRelease={onReleaseRepoGate} releasing={repoGateReleaseLoading} />
        )}
        {isPaused && (
            <div className="rounded bg-yellow-500/10 text-yellow-700 dark:text-yellow-400 px-3 py-1.5 text-xs flex items-center gap-2" data-testid="queue-paused-banner">
                <span className="flex-1">
                    {pauseReason
                        ? <><Tr k="chat.queuePausedDisplayNameFailedAtValue" vars={{ displayName: pauseReason.displayName, value: new Date(pauseReason.failedAt).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }) }} tags={{ b: <strong /> }} /></>
                        : queuePauseRemaining
                            ? <>{tr('chat.queueIsPausedForQueuePauseRemaining', { queuePauseRemaining })}{queuePauseResumeTime ? <>{' '}{tr('chat.resumesAtQueuePauseResumeTime', { queuePauseResumeTime })}</> : <>.</>}</>
                            : <>{tr('chat.queueIsPausedNewTasksWill')}</>
                    }
                </span>
                {pauseReason && (
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onSelectTask(pauseReason.taskId)}
                        data-testid="queue-banner-view-task-btn"
                    >
                        {tr('chat.viewTask')}
                    </Button>
                )}
                <Button variant="ghost" size="sm" disabled={isPauseResumeLoading} onClick={() => onPauseResume()} data-testid="queue-banner-resume-btn">
                    {tr('chat.resume2')}
                </Button>
            </div>
        )}

        {/* Activity toolbar wrapper — the action bar, scope segmented control, and search input form a tight
            3-row block. The parent container's `gap-2 md:gap-3` is too loose between these rows, so they get
            their own sub-container with a compact `gap-1.5` spacing. Each row's own `mb-*` margins have been
            removed to avoid double-spacing. */}
        <div className="flex flex-col gap-1.5">
        {/* Action bar — primary "New chat", refresh utility, and a split pause pill that exposes BOTH "Pause
            All" and "Pause AP" toggles in the activity-compact reference style. Functionality is unchanged:
            each pause toggle drives the same handler that the legacy "⏸ All / ⏸ AP" buttons used (open
            duration menu when running, resume immediately when paused). */}
        <div className={cn('flex items-center gap-1.5')}>
            <button
                type="button"
                onClick={onNewChat ?? onOpenDialog}
                title={newChatDropActive ? tr('chat.dropToStartANewChat') : tr('chat.newChatNewChatKbdLabel', { newChatKbdLabel })}
                data-testid="toolbar-new-chat-btn"
                data-drop-active={newChatDropActive || undefined}
                onDragEnter={handleNewChatDragEnter}
                onDragOver={handleNewChatDragOver}
                onDragLeave={handleNewChatDragLeave}
                onDragEnd={resetNewChatDropState}
                onDrop={handleNewChatDrop}
                className={cn(
                    'flex-1 min-w-0 inline-flex items-center gap-1.5 h-7 pl-2 pr-2 rounded-md text-[12px] leading-none font-medium tracking-tight transition-colors active:translate-y-[0.5px]',
                    newChatDropActive
                        ? 'bg-[#f2f1fd] dark:bg-[#06314f] text-accent-strong dark:text-[#9cdcfe] ring-2 ring-accent/60 ring-inset'
                        : 'bg-panel hover:bg-hover dark:bg-page-dark dark:hover:bg-hover-dark-soft text-ink dark:text-white',
                )}
            >
                <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" className="flex-shrink-0">
                    <path d="M7 2v10M2 7h10" />
                </svg>
                <span className="flex-1 text-left truncate" data-testid={newChatDropActive ? 'new-chat-drop-hint' : undefined}>
                    {newChatDropActive ? tr('chat.dropToStartANewChat') : tr('chat.newChat')}
                </span>
                {!newChatDropActive && (
                    <kbd className="[@media(pointer:coarse)]:hidden font-mono text-[10px] tracking-wider rounded-[3px] px-1 py-px border border-[#1e1e1e]/30 dark:border-white/30 text-ink/85 dark:text-white/85 select-none flex-shrink-0">{newChatKbdLabel}</kbd>
                )}
            </button>

            <Button
                variant="ghost"
                size="sm"
                disabled={isRefreshing}
                loading={isRefreshing}
                onClick={onRefresh}
                title={tr('chat.refreshQueue')}
                data-testid="queue-refresh-btn"
                className="!h-7 !w-7 !p-0 !min-h-0 grid place-items-center bg-white dark:bg-page-dark border border-line dark:border-[#474749] rounded-md !text-[#606060] dark:!text-ink-dark-muted hover:!bg-[#f5f5f5] dark:hover:!bg-panel-dark hover:!text-ink dark:hover:!text-ink-dark"
            >
                {!isRefreshing && (
                    <span className={(isAdmitting || isTaskSubmitting) ? 'inline-block animate-spin' : 'inline-block'}>
                        ↺
                    </span>
                )}
            </Button>

            <ChatListPausePill pane={pane} queueControls={queueControls} quotaData={quotaData} />
        </div>

        {/* Scope segmented control — Chats / [Scheduled] / Automations / All. Only rendered in the Activity
            branch (`!activeTab`); Chats and Tasks tabs already have their own narrow scope. The "Scheduled"
            segment (internal id `loops`) is shown when crons are enabled OR any scheduled-job run exists, so
            it appears whenever it has content even if the cron feature flag is off. Inner spans use
            `whitespace-nowrap` and `min-w-0 truncate` on the label so narrow widths show ellipsis on the
            longest label ("Automations") instead of wrapping the count below. */}
        {!activeTab && (
            <ChatListScopeTabs cronEnabled={cronEnabled} scopeCounts={scopeCounts} activeScope={activeScope} setActiveScope={setActiveScope} />
        )}

        {/* Scheduled slide: schedule-definitions section (feature-flagged, self-gating).
            Sits above the scheduled run instances ("Recent runs"), which keep
            rendering as the Running / Queued / History sections below. */}
        {!activeTab && activeScope === 'loops' && workspaceId && (
            <ScheduledSlideSchedules workspaceId={workspaceId} />
        )}

        {/* Search bar — hidden by default; revealed with Ctrl+F / ⌘F (see the keydown handler). */}
        {searchVisible && (
            <ChatListSearchBox
                search={search}
                placeholder={tr('chat.searchAllConversations')}
                loading={searchLoading}
                count={isServerSearchActive
                    ? searchTotal ?? 0
                    : activityRunningEntries.length
                        + visibleTabFilteredQueued.filter((t: any) => t.kind !== 'pause-marker').length
                        + pinnedActivityEntries.length
                        + activityCompletedEntries.length
                        + visibleFilteredArchived.length
                        + archivedSpawnedTreeGroups.length}
                countTestId="queue-search-count"
                closeTestId="queue-search-close"
            />
        )}
        </div>
        </div>
    );
}
