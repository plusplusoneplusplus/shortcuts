/** What the server's search of all conversations found, in place of the chat list's history sections. */

import React from 'react';
import { SnippetText } from '../../layout/quick-switcher/SnippetText';
import { tr } from '../../../i18n';
import type { ChatListPaneProps } from './ChatListPane';
import type { RenderChatListRow } from './hooks/useChatListRow';

interface ChatListSearchResultsProps {
    pane: Pick<ChatListPaneProps, 'searchResults' | 'searchTotal' | 'searchLoading' | 'searchHasMore' | 'searchLoadingMore' | 'onLoadMoreSearchResults'>;
    searchQuery: string;
    renderChatListRow: RenderChatListRow;
}

export function ChatListSearchResults({ pane, searchQuery, renderChatListRow }: ChatListSearchResultsProps) {
    const { searchResults, searchTotal, searchLoading, searchHasMore, searchLoadingMore, onLoadMoreSearchResults } = pane;
    return (
        <div data-section="search-results" className="-mx-2 md:-mx-4">
            <div className="sticky top-0 z-[2] flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                    {tr('chat.searchResults')}
                </span>
                <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">
                    {searchResults!.length}{searchTotal != null && searchTotal > searchResults!.length ? ` ${tr('chat.ofSearchTotal', { searchTotal })}` : ''}
                </span>
            </div>
            {searchQuery.length === 1 && (
                <div className="text-[10px] text-ink-faint dark:text-[#bbb] italic px-3 py-1" data-testid="search-min-chars-hint">
                    {tr('chat.type2CharactersToSearchAll')}
                </div>
            )}
            {searchResults!.length === 0 && !searchLoading && (
                <div className="text-[10px] text-ink-faint dark:text-[#bbb] px-3 py-1" data-testid="search-no-results">
                    {tr('chat.noMatchingConversationsFound')}
                </div>
            )}
            <div className="flex flex-col">
                {searchResults!.map(task => (
                    <React.Fragment key={task.id}>
                        {renderChatListRow(task, searchResults!, { dataTestid: 'search-result-item' })}
                        {task._searchSnippet && (
                            <div
                                className="px-3 pb-1 -mt-px text-[10px] truncate text-ink-faint dark:text-[#bbb] [&_mark]:bg-yellow-200 [&_mark]:dark:bg-yellow-700/50 [&_mark]:text-inherit [&_mark]:rounded-sm [&_mark]:px-px"
                                data-testid="search-snippet"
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
                        data-testid="search-load-more-btn"
                    >
                        {searchLoadingMore ? tr('common.loading') : tr('chat.loadMoreResults')}
                    </button>
                </div>
            )}
        </div>
    );
}
