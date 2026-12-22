/**
 * AwaySummaryCard — "While you were away": the threads that reported while the user was gone, grouped Needs you /
 * Done / Still working, in place of the turns they posted (see awaySummary.ts).
 */
import { useEffect, useRef, useState } from 'react';
import { ThreadQuestionCard } from './ThreadQuestionCard';
import { AWAY_GROUP_TITLES, AWAY_GROUPS, awayDuration, withAwayThreadGroups, type AwayGroup, type AwayPullRequest, type AwayRow, type AwaySummary } from './awaySummary';
import { useRelayThreadHost } from './relayThreadContext';
import { readLastRead } from './UnreadDivider';
import { locale, tr } from '../../../../i18n';

const ROWS_PER_GROUP = 3;

const GROUP_TEXT: Record<AwayGroup, string> = {
    needsYou: 'text-[#b45309] dark:text-[#f0a43a]',
    done: 'text-[#2f9e5b] dark:text-[#4cc27e]',
    working: 'text-[#5b4bdb] dark:text-[#a59bf8]',
};

const GROUP_DOT: Record<AwayGroup, string> = {
    needsYou: 'bg-[#d97706] dark:bg-[#f0a43a]',
    done: 'bg-[#2f9e5b] dark:bg-[#4cc27e]',
    working: 'bg-[#5b4bdb] dark:bg-[#8577f5]',
};

function PullRequestTag({ pr }: { pr: AwayPullRequest }) {
    const merged = pr.state === 'merged';
    const text = [pr.label, pr.state].filter(Boolean).join(' ');
    const className = `inline-flex flex-shrink-0 rounded-md px-1.5 text-[11.5px] font-semibold no-underline ${merged
        ? 'bg-[#f2f1fb] text-[#5b4bdb] dark:bg-[#2a2840] dark:text-[#a59bf8]'
        : 'bg-[#e8f5ec] text-[#2f7a4b] dark:bg-[#1f2e24] dark:text-[#7fd49b]'}`;
    return pr.url
        ? <a href={pr.url} target="_blank" rel="noreferrer" className={className} data-testid="away-pr">{text}</a>
        : <span className={className} data-testid="away-pr">{text}</span>;
}

function timeText(time: number): string {
    return new Date(time).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
}

function ThreadRowView({ row }: { row: AwayRow }) {
    const host = useRelayThreadHost();
    const [open, setOpen] = useState(false);
    const thread = { chatId: row.chatId, threadId: row.threadId, href: row.href };
    const title = host?.titleFor(thread) ?? row.title;
    const openThread = (event: React.MouseEvent) => {
        if (host?.open(thread)) event.preventDefault();
    };
    return (
        <div className="border-t border-[#ecebf5] first:border-t-0 dark:border-[#2c2b38]" data-testid="away-thread-row">
            <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
                className="flex w-full items-start gap-2 bg-transparent px-1 py-1.5 text-left text-inherit hover:bg-[#f2f1fb] dark:hover:bg-[#2a2840] rounded-md">
                <span className={`mt-[6px] h-[7px] w-[7px] flex-shrink-0 rounded-full ${GROUP_DOT[row.group]}`} aria-hidden="true" />
                <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">{title}</span>
                    {row.line && <span className="block truncate text-[12.5px] text-[#616161] dark:text-[#9a9a9a]">{row.line}</span>}
                    {(row.pullRequests.length > 0 || row.updates.length > 1) && (
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
                            {row.pullRequests.slice(0, 3).map(pr => <PullRequestTag key={pr.label} pr={pr} />)}
                            {row.updates.length > 1 && <span className="text-[11.5px] text-[#848484]">{tr('chat.countUpdates', { count: row.updates.length })}</span>}
                        </span>
                    )}
                </span>
                <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"
                    className={`mt-1 flex-shrink-0 text-[#8a8a8a] transition-transform ${open ? 'rotate-90' : ''}`}>
                    <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>
            {row.waiting && (row.chatId || row.threadId) && (
                <div className="ml-4"><ThreadQuestionCard thread={thread} batchId={row.askBatchId} /></div>
            )}
            {open && (
                <div className="mb-2 ml-4 flex flex-col gap-2 border-l-2 border-[#d6d1f5] pl-3 dark:border-[#44407a]" data-testid="away-thread-updates">
                    {row.updates.map(update => (
                        <div key={update.key} className="min-w-0">
                            <div className="text-[11.5px] text-[#848484]">
                                {timeText(update.time)} · {update.outcome === 'running' ? tr('chat.pullRequest') : update.outcome === 'waiting' ? tr('chat.needsYourAnswer') : update.outcome === 'completed' ? tr('chat.result') : update.outcome}
                            </div>
                            {update.text && <p className="m-0 whitespace-pre-wrap break-words text-[13px] text-[#1e1e1e] dark:text-[#d4d4d4]">{update.text}</p>}
                        </div>
                    ))}
                    {row.href && (
                        <a href={row.href} onClick={openThread} className="text-[12.5px] font-medium text-[#5b4bdb] dark:text-[#a59bf8]" data-testid="away-open-thread">
                            {tr('chat.viewThread')}
                        </a>
                    )}
                </div>
            )}
        </div>
    );
}

export function AwaySummaryCard({ summary: reportedSummary, expanded, onToggle }: {
    summary: AwaySummary;
    expanded: boolean;
    onToggle: () => void;
}) {
    const host = useRelayThreadHost();
    const summary = withAwayThreadGroups(reportedSummary, host?.groupFor, host?.pullRequestsFor);
    const [allOf, setAllOf] = useState<Set<AwayGroup>>(new Set());
    const threads = summary.rows.length;
    return (
        <div className="my-2 rounded-xl border border-[#d6d1f5] bg-[#f7f6fd] px-3 pb-1 pt-2.5 text-[13px] dark:border-[#3a3758] dark:bg-[#1f1e2a]"
            data-testid="away-summary">
            <div className="flex items-baseline gap-2">
                <span className="text-[11.5px] font-semibold uppercase tracking-[0.04em] text-[#5b4bdb] dark:text-[#a59bf8]">{tr('chat.whileYouWereAway')}</span>
                <span className="flex-1" />
                <span className="text-[12px] text-[#848484]">
                    {tr('chat.startCountThreads', { count: threads, start: awayDuration(summary.start, summary.end) })}
                </span>
            </div>
            {!expanded && (
                <>
                    {summary.lead && <p className="my-1.5 text-[14px] text-[#1e1e1e] dark:text-[#e0e0e0]" data-testid="away-lead">{summary.lead}</p>}
                    {AWAY_GROUPS.map(group => {
                        const rows = summary.rows.filter(row => row.group === group);
                        if (!rows.length) return null;
                        const shown = allOf.has(group) ? rows : rows.slice(0, ROWS_PER_GROUP);
                        return (
                            <div key={group} className="mt-1.5" data-testid={`away-group-${group}`}>
                                <div className={`text-[12.5px] font-bold ${GROUP_TEXT[group]}`}>
                                    {AWAY_GROUP_TITLES[group]} <span className="font-normal text-[#848484]">{rows.length}</span>
                                </div>
                                {shown.map(row => <ThreadRowView key={row.key} row={row} />)}
                                {shown.length < rows.length && (
                                    <button type="button" className="ml-4 bg-transparent py-1 text-[12.5px] text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#e0e0e0]"
                                        onClick={() => setAllOf(prev => new Set(prev).add(group))}>
                                        {tr('chat.countMore2', { count: rows.length - shown.length })}
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </>
            )}
            <button type="button" onClick={onToggle} aria-expanded={expanded}
                className="mt-1.5 flex w-full items-center justify-between border-t border-[#e3e0f5] bg-transparent px-1 py-2 text-[13px] font-medium text-[#5b4bdb] dark:border-[#2c2b38] dark:text-[#a59bf8]"
                data-testid="away-toggle">
                <span>{expanded ? tr('chat.showSummary') : tr('chat.showAllCountMessages', { count: summary.turnIndices.length })}</span>
                <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" className={expanded ? 'rotate-180' : ''}>
                    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>
        </div>
    );
}

/** Away this long (page hidden) before coming back folds what came meanwhile. */
const MIN_AWAY_MS = 60_000;

export interface AwayWindow {
    /** Stable per stretch, so "Show all" resets for a new one. */
    key: string;
    left: number;
    back: number;
}

/**
 * The stretch the user missed in this chat: from the last-read point when the chat opens (read before the "New"
 * divider records this visit), or from when the page was hidden for a while, to when they came back.
 */
export function useAwayWindow(chatKey: string | undefined): AwayWindow | null {
    const opened = useRef<{ chatKey: string; left: number | null; at: number } | null>(null);
    if (chatKey && opened.current?.chatKey !== chatKey) {
        opened.current = { chatKey, left: readLastRead(chatKey), at: Date.now() };
    }
    const [returned, setReturned] = useState<{ chatKey: string; left: number; back: number } | null>(null);
    useEffect(() => {
        if (!chatKey) return;
        let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
        const onChange = () => {
            if (document.visibilityState === 'hidden') {
                hiddenAt ??= Date.now();
            } else if (hiddenAt != null) {
                const now = Date.now();
                if (now - hiddenAt >= MIN_AWAY_MS) setReturned({ chatKey, left: hiddenAt, back: now });
                hiddenAt = null;
            }
        };
        document.addEventListener('visibilitychange', onChange);
        return () => document.removeEventListener('visibilitychange', onChange);
    }, [chatKey]);
    if (!chatKey) return null;
    if (returned?.chatKey === chatKey) return { key: `${chatKey}|${returned.left}`, left: returned.left, back: returned.back };
    const first = opened.current;
    return first?.left != null ? { key: `${chatKey}|${first.left}`, left: first.left, back: first.at } : null;
}
