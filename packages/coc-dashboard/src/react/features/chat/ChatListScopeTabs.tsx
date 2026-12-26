/**
 * The chat list's tabs of where a task comes from: chats, scheduled runs, automations or all. "Scheduled" (internal id
 * `loops`) shows when crons are on or any scheduled run exists, so it appears whenever it has content.
 */

import { cn } from '../../ui';
import type { ActivityScope } from './chat-list-task-utils';
import { tr } from '../../../i18n';
import type { ChatListTasks } from './hooks/useChatListTasks';

interface ChatListScopeTabsProps {
    cronEnabled: boolean;
    scopeCounts: ChatListTasks['scopeCounts'];
    activeScope: ActivityScope;
    setActiveScope: (scope: ActivityScope) => void;
}

export function ChatListScopeTabs({ cronEnabled, scopeCounts, activeScope, setActiveScope }: ChatListScopeTabsProps) {
    return (
        <div
            className={cn('grid gap-0 p-0.5 bg-[#f5f5f5] dark:bg-panel-dark border border-line dark:border-[#474749] rounded-md', (cronEnabled || scopeCounts.hasScheduledRuns) ? 'grid-cols-4' : 'grid-cols-3')}
            role="tablist"
            aria-label={tr('chat.activityScope')}
            data-testid="activity-scope-tabs"
        >
            {([
                {
                    id: 'chat' as const,
                    label: tr('chat.chats'),
                    count: scopeCounts.chat,
                    icon: (
                        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2 4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H6l-3 2.5V10a2 2 0 0 1-1-1.7Z" />
                        </svg>
                    ),
                    hidden: false,
                },
                {
                    // Internal id stays `loops` (localStorage value + test ids
                    // unchanged); only the visible label reads "Scheduled".
                    id: 'loops' as const,
                    label: tr('chat.scheduled2'),
                    count: scopeCounts.loops,
                    icon: (
                        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                            <rect x="2" y="3" width="10" height="9" rx="1.5" />
                            <path d="M2 6h10M5 1.5v2.5M9 1.5v2.5" />
                        </svg>
                    ),
                    hidden: !(cronEnabled || scopeCounts.hasScheduledRuns),
                },
                {
                    id: 'auto' as const,
                    label: tr('chat.automations'),
                    count: scopeCounts.auto,
                    icon: (
                        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="7" cy="7" r="2" />
                            <path d="M7 1v2M7 11v2M1 7h2M11 7h2M2.8 2.8l1.4 1.4M9.8 9.8l1.4 1.4M2.8 11.2l1.4-1.4M9.8 4.2l1.4-1.4" />
                        </svg>
                    ),
                    hidden: false,
                },
                {
                    id: 'all' as const,
                    label: tr('common.all'),
                    count: scopeCounts.all,
                    icon: (
                        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                            <rect x="1.5" y="1.5" width="4" height="4" rx="0.5" />
                            <rect x="8.5" y="1.5" width="4" height="4" rx="0.5" />
                            <rect x="1.5" y="8.5" width="4" height="4" rx="0.5" />
                            <rect x="8.5" y="8.5" width="4" height="4" rx="0.5" />
                        </svg>
                    ),
                    hidden: false,
                },
            ]).filter(s => !s.hidden).map(scope => {
                const on = activeScope === scope.id;
                return (
                    <button
                        key={scope.id}
                        type="button"
                        role="tab"
                        aria-selected={on}
                        aria-label={`${scope.label} (${scope.count})`}
                        title={scope.label}
                        onClick={() => setActiveScope(scope.id)}
                        className={cn(
                            'h-[26px] [@media(pointer:coarse)]:h-9 min-w-0 px-1 inline-flex items-center justify-center gap-1 text-[11.5px] leading-none font-medium rounded transition-[background-color,color,box-shadow] duration-100',
                            on
                                ? 'bg-white dark:bg-page-dark text-ink dark:text-ink-dark shadow-[0_1px_0_rgba(0,0,0,0.04),0_0_0_1px_rgba(224,224,224,0.7)] dark:shadow-[0_1px_0_rgba(0,0,0,0.20),0_0_0_1px_rgba(71,71,73,0.7)]'
                                : 'text-[#606060] dark:text-ink-dark-muted hover:text-ink dark:hover:text-ink-dark',
                        )}
                        data-testid={`activity-scope-tab-${scope.id}`}
                        data-active={on || undefined}
                    >
                        <span className="opacity-80 flex-shrink-0">{scope.icon}</span>
                        <span
                            className={cn(
                                'text-[10.5px] font-mono tabular-nums whitespace-nowrap flex-shrink-0',
                                on ? 'text-accent dark:text-accent-dark' : 'text-[#9d9d9d] dark:text-[#7d7d7d]',
                            )}
                            data-testid={`activity-scope-count-${scope.id}`}
                        >
                            {scope.count}
                        </span>
                    </button>
                );
            })}
        </div>
    );
}
