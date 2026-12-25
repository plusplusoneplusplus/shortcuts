/**
 * RelayRow — one quiet, collapsible row for messages between chats (project orchestrator ↔ threads), like the Claude
 * app:
 *
 * Sent to orchestrator, sent to 💬 Fix Safari export ›
 *
 * No box: a status dot or direction arrow, the verb and the thread as a small accent chip. Opened, each message hangs
 * off a thin accent rail, clamped to a few lines with Show more, and links to its thread. A lone thread result opens
 * by default; the rest start folded. The row never looks like a message the user typed.
 */

import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { MarkdownView } from '../../../shared/MarkdownView';
import { ImageGallery } from '../../../ui/ImageGallery';
import { chatMarkdownToHtml } from './markdownHtml';
import { useRelayThreadHost } from './relayThreadContext';
import {
    relayPreview,
    relayTargetText,
    relayVerb,
    relayViewLabel,
    WAITING_LABEL,
    type RelayItem,
    type RelayTarget,
} from './relayMessages';
import { ThreadQuestionCard } from './ThreadQuestionCard';
import { tr } from '../../../../i18n';

function ThreadIcon() {
    return (
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" className="flex-shrink-0">
            <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"
                fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
    );
}

/**
 * The row's leading mark: a status dot for a result (green done, red failed, orange waiting for the user's answer), a
 * pulsing accent dot while a message is still sending, else a small arrow for the direction (↗ sent, ↙ from, ■
 * stopped).
 */
function KindMark({ item }: { item: RelayItem }) {
    if (item.kind === 'autofix') {
        return (
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" className="relay-mark flex-shrink-0 text-[#8a8a8a] dark:text-[#7d7d7d]" data-mark="autofix">
                <path d="M10.5 2.5a3 3 0 0 0-2.8 4.1L3 11.3 4.7 13l4.7-4.7a3 3 0 0 0 4.1-2.8l-1.9 1.9-1.6-.4-.4-1.6z"
                    fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
            </svg>
        );
    }
    if (item.running) {
        return <span className="relay-mark h-[7px] w-[7px] flex-shrink-0 animate-pulse rounded-full bg-[#5b4bdb] dark:bg-[#8577f5]" data-mark="running" aria-hidden="true" />;
    }
    if (item.waiting) {
        return <span className="relay-mark h-[7px] w-[7px] flex-shrink-0 rounded-full bg-[#d97706] dark:bg-[#f0a43a]" data-mark="waiting" aria-hidden="true" />;
    }
    if (item.kind === 'result' || (item.error && !item.retried)) {
        const failed = !!item.error;
        return <span className={`relay-mark h-[7px] w-[7px] flex-shrink-0 rounded-full ${failed ? 'bg-[#c4314b] dark:bg-[#f48771]' : 'bg-[#2f9e5b] dark:bg-[#4cc27e]'}`}
            data-mark={failed ? 'failed' : 'done'} aria-hidden="true" />;
    }
    const path = item.kind === 'sent' ? 'M5 11l6-6M6.5 5H11v4.5'
        : item.kind === 'from' ? 'M11 5l-6 6M9.5 11H5V6.5'
            : 'M5.5 5.5h5v5h-5z';
    return (
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" className="relay-mark flex-shrink-0 text-[#8a8a8a] dark:text-[#7d7d7d]" data-mark={item.kind}>
            <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

/**
 * "orchestrator" as a plain word; a thread as a small accent-tinted chip with its title (full title on hover). The
 * chip opens its thread: in a project, in the side panel (like a Threads row); elsewhere by following its link. It
 * never toggles the row it sits in.
 */
function TargetName({ target, pr }: { target: RelayTarget; pr?: boolean }) {
    const host = useRelayThreadHost();
    if (target.orchestrator) return <span>{tr('chat.orchestrator')}</span>;
    const text = relayTargetText(target, target.title ? undefined : host?.titleFor(target));
    const openable = !pr && (!!target.href || (!!host && !!(target.chatId || target.threadId)));
    const open = (event: { preventDefault(): void; stopPropagation(): void }) => {
        event.preventDefault();
        event.stopPropagation();
        if (host?.open(target)) return;
        if (target.href) window.location.hash = target.href;
    };
    return (
        <span className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-[#f2f1fb] px-1.5 align-bottom font-medium text-[#5b4bdb] dark:bg-[#2a2840] dark:text-[#a59bf8]${openable ? ' cursor-pointer hover:bg-[#e6e3f8] hover:underline dark:hover:bg-[#35324f]' : ''}`}
            title={text} data-testid={pr ? 'relay-pr-chip' : 'relay-thread-chip'}
            {...(openable ? {
                role: 'link',
                tabIndex: 0,
                onClick: open,
                onKeyDown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') open(event); },
            } : {})}>
            {!pr && <ThreadIcon />}
            <span className="truncate" data-testid="relay-thread-name">{text}</span>
        </span>
    );
}

/**
 * "Sent to 💬 Title". A flex row so a long title truncates with an ellipsis
 * instead of the whole chip being clipped away to "Sent to …".
 */
function ItemLabel({ item, first, separator }: { item: RelayItem; first: boolean; separator?: string }) {
    return (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1 whitespace-nowrap align-bottom">
            <span className="flex-shrink-0">{item.retried ? (first ? tr('chat.sentOnRetryTo') : tr('chat.sentOnRetryTo2')) : item.verb ?? relayVerb(item.kind, first)}</span>{' '}
            <TargetName target={item.target} pr={item.kind === 'autofix'} />
            {/* The comma between folded targets rides on the label it follows, so a wrap never leaves it alone on a line. */}
            {separator && <span className="-ml-1 flex-shrink-0" data-testid="relay-separator">{separator}</span>}
        </span>
    );
}

function Chevron({ open }: { open: boolean }) {
    return (
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"
            className={`flex-shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}>
            <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

/** A message's text, hanging off a thin accent rail instead of sitting in a box. */
function RelayBody({ item, wsId }: { item: RelayItem; wsId?: string }) {
    // An auto-fix row opens to the whole prompt; other messages start clamped.
    const [full, setFull] = useState(item.kind === 'autofix');
    const [overflows, setOverflows] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el || full) return;
        const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
        check();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(check);
        observer.observe(el);
        return () => observer.disconnect();
    }, [full, item.content]);
    return (
        <div className="relay-item-body min-w-0 text-[13.5px] text-[#1e1e1e] dark:text-[#dedede] [&_.markdown-body>:first-child]:mt-0 [&_.markdown-body>:last-child]:mb-0">
            <div ref={ref} className={full ? '' : 'line-clamp-4'} data-testid="relay-item-text"
                data-file-link-server={item.fileServerIdentity}>
                <MarkdownView html={chatMarkdownToHtml(item.content ?? '', wsId)} />
            </div>
            {(overflows || full) && item.kind !== 'autofix' && (
                <button type="button" onClick={() => setFull(value => !value)} data-testid="relay-show-more"
                    className="mt-0.5 bg-transparent p-0 text-[12.5px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]">
                    {full ? tr('common.showLess') : tr('common.showMore')}
                </button>
            )}
        </div>
    );
}

/** Results and received images open by default so the payload is visible. */
function opensByDefault(items: RelayItem[]): boolean {
    return items.length === 1 && ((items[0].kind === 'result' && !!items[0].content)
        || (items[0].kind === 'from' && !!items[0].images?.length));
}

export function RelayRow({ items, wsId, defaultOpen, hideSummary }: {
    items: RelayItem[];
    wsId?: string;
    defaultOpen?: boolean;
    /** Only the messages, open: a row that already names them (ThreadBatchRow) shows its own summary. */
    hideSummary?: boolean;
}) {
    const [open, setOpen] = useState(() => defaultOpen ?? opensByDefault(items));
    if (items.length === 0) return null;
    const lone = items.length === 1;
    // An auto-fix row names its PR and failure in the label; its prompt is only shown opened.
    const autoFix = lone && items[0].kind === 'autofix' ? items[0] : undefined;
    // A lone message says what it was about without opening it.
    const preview = !open && lone && !autoFix ? relayPreview(items[0].content) : undefined;
    if (hideSummary) return <RelayItems items={items} lone={lone} wsId={wsId} />;
    const summary = (
        <button
            type="button"
            className={`flex ${autoFix ? 'min-w-0' : 'w-full'} max-w-full items-center gap-1.5 bg-transparent p-0 text-left text-inherit hover:text-[#1e1e1e] dark:hover:text-[#e0e0e0]`}
            aria-expanded={open}
            onClick={() => setOpen(value => !value)}
            data-testid="relay-row-summary"
        >
            {lone && <KindMark item={items[0]} />}
            {/* A lone message's label is one flex line: the verb stays whole and only the thread title truncates. */}
            {/* Folded targets wrap as whole labels (a flex-wrap row), each keeping its comma. */}
            <span className={lone ? 'flex min-w-0' : 'flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5'}>
                {lone ? <ItemLabel item={items[0]} first /> : items.map((item, i) => (
                    <ItemLabel key={item.key} item={item} first={i === 0} separator={i < items.length - 1 ? ', ' : undefined} />
                ))}
            </span>
            {lone && items[0].waiting && (
                <span className="flex-shrink-0 text-[#b45309] dark:text-[#f0a43a]" data-testid="relay-row-waiting">
                    <span aria-hidden="true">· </span>{WAITING_LABEL}
                </span>
            )}
            {lone && items[0].error && !items[0].retried && (
                // The error gives way (truncates, full text on hover) instead of widening the row past the chat column.
                <span className="min-w-0 truncate text-[#c4314b] dark:text-[#f48771]" title={items[0].error} data-testid="relay-row-error">
                    <span aria-hidden="true">· </span>{items[0].error}
                </span>
            )}
            {preview && (
                // The preview starts at zero width and only grows into what the label leaves
                // (up to its own width), so it gives way first and the thread name keeps its room.
                <span className="min-w-0 max-w-max flex-grow basis-0 truncate text-[#8a8a8a] dark:text-[#7d7d7d]" title={preview} data-testid="relay-row-preview">
                    <span aria-hidden="true">· </span>{preview}
                </span>
            )}
            <Chevron open={open} />
        </button>
    );
    return (
        <div className={`relay-row py-1 text-[13px] ${open ? 'mb-2' : ''} text-[#616161] dark:text-[#9a9a9a]`} data-testid="relay-row"
            {...(autoFix ? { 'data-relay-kind': 'autofix' } : {})}>
            {autoFix ? (
                // The PR link sits beside the toggle, never inside it, so it opens the PR without folding the row.
                <div className="flex min-w-0 max-w-full items-center gap-2">
                    {summary}
                    {autoFix.target.href && (
                        <a href={autoFix.target.href} target="_blank" rel="noopener noreferrer"
                            className="flex-shrink-0 text-[12px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]"
                            data-testid="relay-pr-link">
                            {relayViewLabel(autoFix.target, 'autofix')}
                        </a>
                    )}
                </div>
            ) : summary}
            <WaitingQuestions items={items} />
            {open && <RelayItems items={items} lone={lone} wsId={wsId} />}
        </div>
    );
}

/** "27 messages from orchestrator ›": messages in a row from the orchestrator. Opened, each shows as its own row below. */
export function OrchestratorRunRow({ count, open, onToggle }: { count: number; open: boolean; onToggle: (row: HTMLElement) => void }) {
    return (
        <button type="button" aria-expanded={open} data-testid="orchestrator-run" onClick={event => onToggle(event.currentTarget)}
            className="flex max-w-full items-center gap-1.5 bg-transparent p-0 py-1 text-left text-[13px] text-[#616161] hover:text-[#1e1e1e] dark:text-[#9a9a9a] dark:hover:text-[#e0e0e0]">
            {tr('chat.countMessagesFromOrchestrator', { count })}
            <Chevron open={open} />
        </button>
    );
}

/** The open questions of each thread that waits on the user, answerable here, whether or not the row is open. */
export function WaitingQuestions({ items }: { items: RelayItem[] }) {
    const waiting = items.filter(item => item.waiting && (item.target.chatId || item.target.threadId));
    if (!waiting.length) return null;
    return <>{waiting.map(item => <ThreadQuestionCard key={item.key} thread={item.target} batchId={item.askBatchId} />)}</>;
}

/** The messages hanging off the accent rail, each with its label (when several), text and thread link. */
function RelayItems({ items, lone, wsId }: { items: RelayItem[]; lone: boolean; wsId?: string }) {
    return (
        // No box: each message hangs off a thin accent rail under its label.
        <div className="ml-[3px] mt-1.5 flex flex-col gap-2.5 border-l-2 border-[#d6d1f5] pl-3 dark:border-[#44407a]" data-testid="relay-row-items">
            {items.map(item => (
                <div key={item.key} className="min-w-0" data-testid="relay-item" data-relay-kind={item.kind}>
                    {/* The summary above already names a lone message (and its failure); only its state is added here. */}
                    {(!lone || item.running) && (
                        <div className="mb-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] text-[#616161] dark:text-[#9a9a9a]" data-testid="relay-item-label">
                            {!lone && <KindMark item={item} />}
                            {!lone && <ItemLabel item={item} first />}
                            {item.running && <span className="text-[#848484]">{!lone ? tr('chat.sending2') : tr('chat.sending3')}</span>}
                            {!lone && item.error && !item.retried && <span className="text-[#c4314b] dark:text-[#f48771]">· {item.error}</span>}
                            {!lone && item.waiting && <span className="text-[#b45309] dark:text-[#f0a43a]">· {WAITING_LABEL}</span>}
                        </div>
                    )}
                    {item.retried && item.error && <p className="mb-1 text-[#616161] dark:text-[#9a9a9a]">{tr('chat.earlierAttemptError', { error: item.error })}</p>}
                    {item.content && <RelayBody item={item} wsId={wsId} />}
                    {!!item.images?.length && <ImageGallery images={item.images} />}
                    {item.target.href && item.kind !== 'autofix' && (
                        <a href={item.target.href} className="mt-1 inline-block text-[12px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]"
                            data-testid="relay-view-link">
                            {relayViewLabel(item.target)}
                        </a>
                    )}
                </div>
            ))}
        </div>
    );
}
