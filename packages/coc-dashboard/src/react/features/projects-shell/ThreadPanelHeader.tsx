/**
 * ThreadPanelHeader — the one header row of a thread opened inside the Projects panel's Threads tab, as in the Claude
 * app: back to the list, the thread's stage and title, a pin toggle, the chat's "i" details, a way out to the
 * full-width chat. The embedded chat hides its own header, so the title is never shown twice.
 */

import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { ChatMetadataButton, type ChatHeaderMetadata } from '../chat/conversation/ChatMetadataButton';
import { ThreadStageBadge, ThreadStageDot } from './ThreadStateDot';
import type { ThreadStage } from './projectsModel';
import { RunLocationIcon, type RunLocation } from './RunLocationIcon';
import { tr } from '../../../i18n';

export interface ThreadPanelHeaderProps {
    title: string;
    /** The thread's stage, in the same words as the list's groups. */
    stage: ThreadStage;
    /** The last run failed: the dot stays red. */
    failed?: boolean;
    /** The full-width chat route. */
    href: string;
    /** The embedded chat's header details, once it has loaded. */
    meta: ChatHeaderMetadata | null;
    onBack: () => void;
    /** The thread's outputs (artifacts), shown under the title row. */
    outputs?: ReactNode;
    /** Where the thread runs: an icon after the title, the machine in its tip. */
    location?: RunLocation;
    /**
     * Receives the element where the embedded chat puts its own actions (a sandbox's PR chips, Create PRs and ⋯
     * menu), so they share this row instead of drawing a second one.
     */
    actionsRef?: (element: HTMLDivElement | null) => void;
    /** Whether the thread is pinned; the pin toggle shows only with {@link onTogglePin}. */
    pinned?: boolean;
    onTogglePin?: () => void;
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

function PinIcon({ filled }: { filled: boolean }) {
    return (
        <svg width="13" height="13" viewBox="0 0 16 16" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
            <path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14" />
        </svg>
    );
}

const ICON_BUTTON = 'flex h-7 w-7 flex-none items-center justify-center rounded-md text-[#616161] no-underline hover:bg-[#ececec] hover:text-[#1e1e1e] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e] dark:hover:text-white';

export function ThreadPanelHeader({ title, stage, failed = false, href, meta, onBack, outputs, location, actionsRef, pinned = false, onTogglePin }: ThreadPanelHeaderProps) {
    return (
        <div className="flex flex-none flex-col gap-0.5 border-b border-[#e0e0e0] px-1.5 py-1.5 dark:border-[#2b2b2b]" data-testid="projects-panel-thread-header">
            <div className="flex min-w-0 items-center gap-1.5">
                <button type="button" onClick={onBack} aria-label={tr('projects.backToThreads')} title={tr('projects.backToThreadsEsc')} data-testid="projects-panel-back" className={ICON_BUTTON}>
                    {BACK_ICON}
                </button>
                <ThreadStageDot stage={stage} failed={failed} />
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]" title={title} data-testid="projects-panel-thread-title">{title}</span>
                {location && <RunLocationIcon location={location} focusable className="mx-0.5" testId="projects-panel-thread-location" />}
                <ThreadStageBadge stage={stage} />
                {actionsRef && <div ref={actionsRef} className="flex flex-none items-center gap-1.5 empty:hidden" data-testid="projects-panel-thread-actions" />}
                {onTogglePin && (
                    <button type="button" onClick={onTogglePin} aria-pressed={pinned} aria-label={pinned ? tr('projects.unpinThread') : tr('projects.pinThread')} title={pinned ? tr('projects.unpin') : tr('projects.pin')}
                        data-testid="projects-panel-pin" className={ICON_BUTTON}>
                        <PinIcon filled={pinned} />
                    </button>
                )}
                {meta && <ChatMetadataButton {...meta} triggerClassName={ICON_BUTTON} />}
                <a href={href} aria-label={tr('projects.openFullWidth')} title={tr('projects.openFullWidth')} data-testid="projects-panel-open-full" className={ICON_BUTTON}>
                    {OPEN_FULL_ICON}
                </a>
            </div>
            {outputs && <div className="pl-9">{outputs}</div>}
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
