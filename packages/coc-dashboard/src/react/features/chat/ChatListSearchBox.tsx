/** The chat list's search box, which Ctrl+F / ⌘F reveals, with the number of matches. */

import type { RefObject } from 'react';
import { platformShortcutLabel } from './hooks/useChatListSectionVisibility';
import { tr } from '../../../i18n';

/** The search of the chat list, shared by its box and its sections. */
export interface ChatListSearch {
    searchQuery: string;
    setSearchQuery: (query: string) => void;
    searchVisible: boolean;
    searchInputRef: RefObject<HTMLInputElement>;
    /** The server's search results replace the sections. */
    isServerSearchActive: boolean;
}

interface ChatListSearchBoxProps {
    search: ChatListSearch;
    placeholder: string;
    loading: boolean | undefined;
    count: number;
    countTestId?: string;
    closeTestId: string;
}

export function ChatListSearchBox({ search, placeholder, loading, count, countTestId, closeTestId }: ChatListSearchBoxProps) {
    const { searchQuery, setSearchQuery, searchInputRef } = search;
    return (
        <div className="relative">
            <span className="absolute left-[7px] top-1/2 -translate-y-1/2 text-ink-faint dark:text-ink-dark-soft pointer-events-none" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                    <circle cx="7" cy="7" r="4.5" />
                    <path d="M10.5 10.5l3 3" />
                </svg>
            </span>
            <input
                ref={searchInputRef}
                type="text"
                placeholder={placeholder}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full h-7 rounded-md border border-line dark:border-[#474749] bg-[#f7f7f8] dark:bg-page-dark pl-[26px] pr-14 text-[12.5px] leading-none text-ink dark:text-ink-dark placeholder:text-ink-faint outline-none focus:border-accent dark:focus:border-accent-dark focus:bg-white dark:focus:bg-panel-dark focus:shadow-[0_0_0_3px_rgba(91,75,219,0.22)]"
                data-testid="queue-search-input"
                aria-label={tr('chat.searchConversations')}
            />
            {loading ? (
                <span className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint animate-pulse" data-testid="search-loading-indicator">⏳</span>
            ) : !searchQuery ? (
                <kbd className="[@media(pointer:coarse)]:hidden absolute right-[6px] top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-ink-faint dark:text-ink-dark-soft border border-line dark:border-[#474749] bg-white dark:bg-panel-dark rounded-[3px] px-1 py-px pointer-events-none select-none">
                    {platformShortcutLabel('F')}
                </kbd>
            ) : (
                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                    <span className="text-ink-faint tabular-nums text-[10px]" data-testid={countTestId}>{count}</span>
                    <button
                        className="text-ink-faint hover:text-[#333] dark:hover:text-ink-dark leading-none text-[12px]"
                        onClick={() => setSearchQuery('')}
                        data-testid={closeTestId}
                        aria-label={tr('chat.clearSearch')}
                    >✕</button>
                </div>
            )}
        </div>
    );
}
