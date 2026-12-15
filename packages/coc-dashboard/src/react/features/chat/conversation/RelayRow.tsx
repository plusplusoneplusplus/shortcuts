/**
 * RelayRow — one quiet, collapsible row for messages between chats (project
 * orchestrator ↔ threads), like the Claude app:
 *
 *   Sent to orchestrator, sent to 💬 Fix Safari export ›
 *
 * Expanded, each message shows its label ("Sent to orchestrator", "From 💬
 * Build the iOS app", "Result from …"), the text, and a View thread link.
 * Collapsed by default; the row never looks like a message the user typed.
 */

import { useState } from 'react';
import { MarkdownView } from '../../../shared/MarkdownView';
import { chatMarkdownToHtml } from './markdownHtml';
import {
    relayPreview,
    relayTargetText,
    relayVerb,
    relayViewLabel,
    type RelayItem,
    type RelayTarget,
} from './relayMessages';

function ThreadIcon() {
    return (
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" className="flex-shrink-0">
            <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"
                fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
    );
}

/** "orchestrator" as a plain word; a thread as an icon + title in the primary text color (full title on hover). */
function TargetName({ target }: { target: RelayTarget }) {
    if (target.orchestrator) return <span>orchestrator</span>;
    const text = relayTargetText(target);
    return (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1 align-bottom text-[#1e1e1e] dark:text-[#e0e0e0]"
            title={text} data-testid="relay-thread-chip">
            <ThreadIcon />
            <span className="truncate" data-testid="relay-thread-name">{text}</span>
        </span>
    );
}

/**
 * "Sent to 💬 Title". A flex row so a long title truncates with an ellipsis
 * instead of the whole chip being clipped away to "Sent to …".
 */
function ItemLabel({ item, first }: { item: RelayItem; first: boolean }) {
    return (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1 whitespace-nowrap align-bottom">
            <span className="flex-shrink-0">{relayVerb(item.kind, first)}</span>{' '}
            <TargetName target={item.target} />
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

export function RelayRow({ items, wsId, defaultOpen = false }: { items: RelayItem[]; wsId?: string; defaultOpen?: boolean }) {
    const [open, setOpen] = useState(defaultOpen);
    if (items.length === 0) return null;
    // A lone message says what it was about without opening it.
    const preview = !open && items.length === 1 ? relayPreview(items[0].content) : undefined;
    return (
        <div className={`relay-row py-0.5 text-[13px] ${open ? 'mb-2' : ''} text-[#616161] dark:text-[#9a9a9a]`} data-testid="relay-row">
            <button
                type="button"
                className="flex w-full max-w-full items-center gap-1 bg-transparent p-0 text-left text-inherit hover:text-[#1e1e1e] dark:hover:text-[#e0e0e0]"
                aria-expanded={open}
                onClick={() => setOpen(value => !value)}
                data-testid="relay-row-summary"
            >
                {/*
                  * The labels wrap as whole units, each carrying its own comma, so a separator
                  * never lands alone on a line. A label wider than the line takes the full width
                  * and only its thread title truncates; a lone label is a single flex line, so the
                  * verb stays whole and the preview below gives way first.
                  */}
                <span className="flex min-w-0 flex-wrap items-center gap-x-1" data-testid="relay-row-labels">
                    {items.map((item, i) => (
                        <span key={item.key} className="flex min-w-0 max-w-full items-center">
                            <ItemLabel item={item} first={i === 0} />
                            {i < items.length - 1 && <span className="flex-shrink-0">, </span>}
                        </span>
                    ))}
                </span>
                {preview && (
                    // The preview starts at zero width and only grows into what the label leaves
                    // (up to its own width), so it gives way first and the thread name keeps its room.
                    <span className="min-w-0 max-w-max flex-grow basis-0 truncate text-[#8a8a8a] dark:text-[#7d7d7d]" title={preview} data-testid="relay-row-preview">
                        <span aria-hidden="true">· </span>{preview}
                    </span>
                )}
                <Chevron open={open} />
            </button>
            {open && (
                // Each message sits in its own inset block so it reads as separate from the reply around it.
                <div className="mt-1.5 flex flex-col gap-2" data-testid="relay-row-items">
                    {items.map(item => (
                        <div key={item.key}
                            className="min-w-0 rounded-lg border border-[#e3e3e3] bg-[#f7f7f7] px-3 py-2 dark:border-[#3c3c3c] dark:bg-[#252526]"
                            data-testid="relay-item" data-relay-kind={item.kind}>
                            {/* The summary above already names a lone message; only its state is added here. */}
                            {(items.length > 1 || item.running || item.error) && (
                                <div className="mb-1 flex min-w-0 items-center gap-1.5 text-[12.5px] text-[#616161] dark:text-[#9a9a9a]" data-testid="relay-item-label">
                                    {items.length > 1 && <ItemLabel item={item} first />}
                                    {item.running && <span className="text-[#848484]">{items.length > 1 ? '· ' : ''}sending…</span>}
                                    {item.error && <span className="text-[#c4314b] dark:text-[#f48771]">{items.length > 1 || item.running ? '· ' : ''}{item.error}</span>}
                                </div>
                            )}
                            {item.content && (
                                <div className="relay-item-body max-h-80 overflow-y-auto text-[13.5px] text-[#1e1e1e] dark:text-[#dedede]"
                                    data-file-link-server={item.fileServerIdentity}>
                                    <MarkdownView html={chatMarkdownToHtml(item.content, wsId)} />
                                </div>
                            )}
                            {item.target.href && (
                                <a href={item.target.href} className="mt-1.5 inline-block text-[12.5px] text-[#5b4bdb] underline underline-offset-2 dark:text-[#8577f5]"
                                    data-testid="relay-view-link">
                                    {relayViewLabel(item.target)}
                                </a>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
