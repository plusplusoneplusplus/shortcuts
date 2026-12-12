/**
 * ThreadPanelHeader — the one header row of a thread opened inside the
 * Projects panel's Threads tab, as in the Claude app: back to the list, the
 * thread's state and title, its pull requests, the chat's "i" details, and a
 * way out to the full-width chat. The embedded chat hides its own header, so
 * the title is never shown twice.
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ChatMetadataButton, type ChatHeaderMetadata } from '../chat/conversation/ChatMetadataButton';
import { ThreadStateBadge, ThreadStateDot } from './ThreadStateDot';
import type { ThreadState } from './projectsModel';

export interface ThreadPanelHeaderProps {
    title: string;
    state: ThreadState;
    pullRequests?: ReadonlyArray<{ name: string; url: string }>;
    /** The full-width chat route. */
    href: string;
    /** The embedded chat's header details, once it has loaded. */
    meta: ChatHeaderMetadata | null;
    onBack: () => void;
    /** "#123" for a pull request URL. */
    prLabel: (url: string) => string;
}

const BACK_ICON = (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 3 5 8l5 5" />
    </svg>
);

const OPEN_FULL_ICON = (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9.5 2.5h4v4M13.5 2.5 8 8M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3" />
    </svg>
);

const ICON_BUTTON = 'flex h-7 w-7 flex-none items-center justify-center rounded-md text-[#616161] no-underline hover:bg-[#ececec] hover:text-[#1e1e1e] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e] dark:hover:text-white';

export function ThreadPanelHeader({ title, state, pullRequests, href, meta, onBack, prLabel }: ThreadPanelHeaderProps) {
    return (
        <div className="flex flex-none flex-col gap-0.5 border-b border-[#e0e0e0] px-1.5 py-1.5 dark:border-[#2b2b2b]" data-testid="projects-panel-thread-header">
            <div className="flex min-w-0 items-center gap-1.5">
                <button type="button" onClick={onBack} aria-label="Back to threads" title="Back to threads (Esc)" data-testid="projects-panel-back" className={ICON_BUTTON}>
                    {BACK_ICON}
                </button>
                <ThreadStateDot state={state} />
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]" title={title} data-testid="projects-panel-thread-title">{title}</span>
                <ThreadStateBadge state={state} />
                {meta && <ChatMetadataButton {...meta} triggerClassName={ICON_BUTTON} />}
                <a href={href} aria-label="Open full width" title="Open full width" data-testid="projects-panel-open-full" className={ICON_BUTTON}>
                    {OPEN_FULL_ICON}
                </a>
            </div>
            {pullRequests && pullRequests.length > 0 && (
                <div className="flex flex-wrap gap-x-3 pl-9 text-[11.5px]">
                    {pullRequests.map(pr => (
                        <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer" data-testid="projects-panel-thread-pr"
                            className="truncate text-[#1a7f37] no-underline hover:underline dark:text-[#3fb950]">
                            ⇄ {prLabel(pr.url)} <span className="text-[#616161] dark:text-[#a0a0a0]">· {pr.name}</span>
                        </a>
                    ))}
                </div>
            )}
        </div>
    );
}

/**
 * Esc in an opened thread goes back to the list, unless it belongs to
 * something else: a field being typed in, an open menu or dialog.
 */
export function backOnEscape(event: ReactKeyboardEvent, onBack: () => void): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]')) return;
    if (document.querySelector('[role="dialog"], [role="menu"]')) return;
    event.preventDefault();
    onBack();
}
