/** The Chats tab of the chat list: running and pinned chats, folders, then the rest by age, with search and status chips. */

import React from 'react';
import { Button, cn } from '../../ui';
import { useCocClient } from '../../repos/cloneRouting';
import { CopilotCliSessionsSection } from './CopilotCliSessionsSection';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import type { RalphHistoryEntry, RalphSession } from './ralph-session-grouping';
import { isSpawnedTreeEntry, type SpawnedTreeEntry } from './spawned-tree-grouping';
import type { PinnedListEntry } from './group-pinning';
import { SnippetText } from '../../layout/quick-switcher/SnippetText';
import { tr } from '../../../i18n';
import type { ChatListPaneProps } from './ChatListPane';
import { ChatListSearchBox, type ChatListSearch } from './ChatListSearchBox';
import type { ChatListFilter, ChatListGroups } from './hooks/useChatListGroups';
import type { RenderChatListRow } from './hooks/useChatListRow';
import type { ChatListRowGroups } from './hooks/useChatListRowGroups';
import type { ChatListSectionVisibility } from './hooks/useChatListSectionVisibility';
import type { ChatListTasks } from './hooks/useChatListTasks';

interface ChatListChatsTabProps {
    pane: Pick<ChatListPaneProps,
        'onNewChat' | 'onOpenDialog' | 'isMobile' | 'workspaceId' | 'onSelectTask' | 'onRefresh'
        | 'searchResults' | 'searchLoading' | 'searchTotal' | 'searchHasMore' | 'searchLoadingMore' | 'onLoadMoreSearchResults'>;
    search: ChatListSearch;
    chatGroups: NonNullable<ChatListGroups['chatGroups']>;
    chatAllItems: ChatListTasks['chatAllItems'];
    groups: ChatListGroups;
    visibility: ChatListSectionVisibility;
    rowGroups: ChatListRowGroups;
    renderChatListRow: RenderChatListRow;
    chatFilter: ChatListFilter;
    setChatFilter: (filter: ChatListFilter) => void;
    cloneClient: ReturnType<typeof useCocClient>;
}

export function ChatListChatsTab({
    pane, search, chatGroups, chatAllItems, groups, visibility, rowGroups, renderChatListRow, chatFilter, setChatFilter, cloneClient,
}: ChatListChatsTabProps) {
    const {
        onNewChat, onOpenDialog, isMobile, workspaceId, onSelectTask, onRefresh,
        searchResults, searchLoading, searchTotal, searchHasMore, searchLoadingMore, onLoadMoreSearchResults,
    } = pane;
    const { searchQuery, searchVisible, isServerSearchActive } = search;
    const { chatFolderRows, todayGrouped, weekGrouped, olderGrouped, chatRangeRows } = groups;
    const { showArchived, setShowArchived } = visibility;
    const { renderRalphSessionGroup, renderSpawnedTreeEntry, renderFoldersSection, renderPinnedEntry, unfiledDropProps } = rowGroups;

    return (
        <>
            <div
                className="sticky top-0 z-10 -mx-2 md:-mx-4 px-2 md:px-4 py-1.5 md:py-2 flex flex-col gap-2 md:gap-3 border-b border-line dark:border-line-dark bg-white/[0.98] dark:bg-page-dark/[0.98] backdrop-blur-md backdrop-saturate-150"
                data-testid="chat-list-fixed-header"
            >
            <div className="flex items-center justify-between gap-2">
                <Button variant="ghost" size="sm" onClick={onNewChat ?? onOpenDialog} className={cn("self-start", isMobile && "hidden")} data-testid="new-chat-btn">
                    {tr('chat.newChat2')}
                </Button>
            </div>

            {/* Search bar — hidden by default; revealed with Ctrl+F / ⌘F (see the keydown handler). */}
            {searchVisible && (
                <ChatListSearchBox
                    search={search}
                    placeholder={tr('chat.search')}
                    loading={searchLoading}
                    count={isServerSearchActive ? searchTotal ?? 0 : chatAllItems.pinned.length + chatAllItems.unpinned.length + chatAllItems.archived.length}
                    countTestId="search-match-count"
                    closeTestId="chat-search-close"
                />
            )}

            {/* Filter chips: All / Running / Failed (chips with zero count auto-hide except All) */}
            {!isServerSearchActive && (
                <div className="flex flex-wrap gap-[3px]" role="tablist" aria-label={tr('chat.filterChats')}>
                    {([
                        { id: 'all' as const, label: tr('common.all'), count: chatGroups.counts.all },
                        { id: 'running' as const, label: tr('chat.running2'), count: chatGroups.counts.running, dot: 'running' as const },
                        { id: 'failed' as const, label: tr('chat.failed2'), count: chatGroups.counts.failed, dot: 'failed' as const },
                    ]).filter(c => c.id === 'all' || c.count > 0).map(chip => {
                        const isOn = chatFilter === chip.id;
                        return (
                            <button
                                key={chip.id}
                                role="tab"
                                aria-selected={isOn}
                                data-filter={chip.id}
                                data-testid={`chat-filter-chip-${chip.id}`}
                                onClick={() => setChatFilter(chip.id)}
                                className={cn(
                                    'inline-flex items-center gap-[5px] rounded-[5px] border px-[7px] py-[4px] text-[11.5px] leading-none transition-[background-color,color,border-color] duration-100',
                                    isOn
                                        ? 'text-ink dark:text-[#ffffff] bg-accent/[0.10] dark:bg-accent-dark/[0.16] border-accent/35 dark:border-accent-dark/40'
                                        : 'text-[#606060] dark:text-ink-dark-muted border-transparent hover:bg-[#f5f5f5] dark:hover:bg-[#2a2a2b] hover:text-ink dark:hover:text-ink-dark',
                                )}
                            >
                                {chip.dot === 'running' && (
                                    <span className="inline-block w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark animate-pulse" aria-hidden="true" />
                                )}
                                {chip.dot === 'failed' && (
                                    <span className="inline-block w-[5px] h-[5px] rounded-full bg-red-500" aria-hidden="true" />
                                )}
                                <span>{chip.label}</span>
                                <span className={cn('font-mono text-[10.5px] tabular-nums', isOn ? 'text-accent dark:text-accent-dark' : 'text-[#9d9d9d] dark:text-[#7d7d7d]')}>
                                    {chip.count}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}
            </div>

            {/* FTS5 server-side search results (replaces normal sections when active) */}
            {isServerSearchActive ? (
                <div data-testid="chat-search-results">
                    <div className="flex items-center gap-1 text-[11px] uppercase text-ink-faint dark:text-ink-dark-soft font-medium mb-1">
                        {tr('chat.searchResults')}
                        <span className="text-[10px]">({searchResults!.length}{searchTotal != null && searchTotal > searchResults!.length ? ` ${tr('chat.ofSearchTotal', { searchTotal })}` : ''})</span>
                    </div>
                    {searchQuery.length === 1 && (
                        <div className="text-[10px] text-ink-faint dark:text-[#bbb] italic" data-testid="chat-search-min-chars-hint">
                            {tr('chat.type2CharactersToSearchAll')}
                        </div>
                    )}
                    {searchResults!.length === 0 && !searchLoading && (
                        <div className="text-[10px] text-ink-faint dark:text-[#bbb]" data-testid="chat-search-no-results">
                            {tr('chat.noMatchingChatsFound')}
                        </div>
                    )}
                    <div className="-mx-2 md:-mx-4 mt-1 flex flex-col">
                        {searchResults!.map(task => (
                            <React.Fragment key={task.id}>
                                {renderChatListRow(task, searchResults!, { dataTestid: 'chat-search-result-item' })}
                                {task._searchSnippet && (
                                    <div
                                        className="px-3 pb-1 -mt-px text-[10px] truncate text-ink-faint dark:text-[#bbb] [&_mark]:bg-yellow-200 [&_mark]:dark:bg-yellow-700/50 [&_mark]:text-inherit [&_mark]:rounded-sm [&_mark]:px-px"
                                        data-testid="chat-search-snippet"
                                    >
                                        <SnippetText snippet={task._searchSnippet} />
                                    </div>
                                )}
                            </React.Fragment>
                        ))}
                    </div>
                    {searchHasMore && onLoadMoreSearchResults && (
                        <div className="px-4 py-2">
                            <button
                                onClick={onLoadMoreSearchResults}
                                disabled={searchLoadingMore}
                                className="w-full text-xs text-ink-faint dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed py-1"
                                data-testid="chat-search-load-more-btn"
                            >
                                {searchLoadingMore ? tr('common.loading') : tr('chat.loadMoreResults')}
                            </button>
                        </div>
                    )}
                </div>
            ) : (
                /* Status-priority groups: Running → Pinned → Today → This week → Older → Archived */
                <div className="-mx-2 md:-mx-4 flex flex-col">
                    {(() => {
                        const sections = [
                            { id: 'running', label: tr('chat.running2'), items: chatGroups.runningChats, variant: 'running' as const },
                            { id: 'pinned', label: tr('chat.pinned'), items: chatGroups.pinnedChats, variant: 'pinned' as const },
                            // Folders sit here — after Running/Pinned, before the date buckets.
                            { id: 'today', label: tr('chat.today'), items: todayGrouped, variant: 'plain' as const },
                            { id: 'week', label: tr('chat.thisWeek'), items: weekGrouped, variant: 'plain' as const },
                            { id: 'older', label: tr('chat.older'), items: olderGrouped, variant: 'plain' as const },
                        ];
                        const visible = sections.filter(s => s.items.length > 0);
                        const dateBucketIds = new Set(['today', 'week', 'older']);
                        const rendered = visible
                            .map(section => (
                                <div
                                    key={section.id}
                                    data-section={section.id}
                                    // Dragging a chat back out onto a date bucket unfiles
                                    // it; Running and Pinned are not unfile targets, since
                                    // a filed row legitimately appears in both.
                                    {...(dateBucketIds.has(section.id) ? unfiledDropProps : {})}
                                >
                                    <div
                                        className={cn(
                                            'sticky top-0 z-[2] flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150',
                                            section.variant === 'running' && 'bg-accent/[0.07] dark:bg-accent-dark/[0.10] border-line/80 dark:border-line-dark/80',
                                            section.variant === 'pinned' && 'bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80',
                                            section.variant === 'plain' && 'bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80',
                                        )}
                                    >
                                        <span className={cn(
                                            'inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em]',
                                            section.variant === 'running' && 'text-accent dark:text-accent-dark',
                                            section.variant === 'pinned' && 'text-ink-faint dark:text-ink-dark-soft',
                                            section.variant === 'plain' && 'text-ink-faint dark:text-ink-dark-soft',
                                        )}>
                                            {section.variant === 'running' && (
                                                <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark animate-pulse" aria-hidden="true" />
                                            )}
                                            {section.variant === 'pinned' && (
                                                <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark" aria-hidden="true" />
                                            )}
                                            {section.label}
                                        </span>
                                        <span className={cn(
                                            'text-[10px] leading-none font-mono tabular-nums',
                                            section.variant === 'running' ? 'text-accent dark:text-accent-dark font-semibold' : 'text-ink-faint dark:text-ink-dark-soft',
                                        )}>{section.items.length}</span>
                                     </div>
                                     {section.variant === 'pinned' && section.items.map(entry => renderPinnedEntry(entry as PinnedListEntry, chatRangeRows))}
                                     {section.variant !== 'pinned' && section.items.map((entry: RalphHistoryEntry | SpawnedTreeEntry) => {
                                           if (isSpawnedTreeEntry(entry)) {
                                               return renderSpawnedTreeEntry(entry, chatRangeRows);
                                           }
                                           if (entry.kind === 'ralph-session') {
                                               return renderRalphSessionGroup(entry as RalphSession, chatRangeRows);
                                           }
                                         return renderChatListRow(entry, chatRangeRows);
                                     })}
                                </div>
                            ));
                        const firstDateBucket = visible.findIndex(s => dateBucketIds.has(s.id));
                        const cut = firstDateBucket === -1 ? rendered.length : firstDateBucket;
                        return [
                            ...rendered.slice(0, cut),
                            <React.Fragment key="folders">{renderFoldersSection(chatFolderRows, chatRangeRows)}</React.Fragment>,
                            ...rendered.slice(cut),
                        ];
                    })()}

                    {chatGroups.flatVisible.length === 0 && !searchQuery && (
                        <div className="text-center text-xs text-ink-faint py-4 px-3">
                            {chatFilter === 'all' ? tr('chat.noChatSessionsYet') : tr('chat.noChatsMatchThisFilter')}
                        </div>
                    )}
                    {chatGroups.flatVisible.length === 0 && searchQuery && (
                        <div className="text-center text-xs text-ink-faint py-4 px-3" data-testid="chat-search-empty-state">
                            {tr('chat.noChatsMatchingSearchQuery', { searchQuery })}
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

                    {(chatGroups.archivedChats.length > 0 || chatGroups.archivedSpawnedTrees.length > 0) && (
                        <div data-section="archived">
                            <button
                                className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80 hover:bg-[#f5f5f5] dark:hover:bg-panel-dark transition-colors backdrop-blur-md backdrop-saturate-150"
                                onClick={() => setShowArchived(!showArchived)}
                                data-testid="chat-archived-toggle"
                            >
                                <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                    <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
                                    {tr('chat.archived')}
                                </span>
                                <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{chatGroups.archivedChats.length + chatGroups.archivedSpawnedTrees.length}</span>
                            </button>
                            {showArchived && (
                                <div className="opacity-70">
                                    {chatGroups.archivedSpawnedTrees.map(entry => renderSpawnedTreeEntry(entry, chatRangeRows))}
                                    {chatGroups.archivedChats.map(task => renderChatListRow(task, chatGroups.archivedChats))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}
        </>
    );
}
