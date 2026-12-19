/**
 * ThreadBatchRow — several thread results posted to a chat as one message,
 * shown in the relay row style (see RelayRow):
 *
 *   ●●● Results from [💬 3 threads ▾] ›
 *
 * The violet "N threads" chip opens a list of the threads (status dot, title,
 * first pull request); each row opens its thread, including results that
 * steered into the reply later. The chevron opens this message's results on
 * the accent rail, as a folded RelayRow does.
 */

import { useState } from 'react';
import { useDismissableMenu } from '../../repo-detail/unified-right-panel/useDismissableMenu';
import { RelayRow, WaitingQuestions } from './RelayRow';
import { relayTargetText, WAITING_LABEL, type RelayItem } from './relayMessages';

function StatusDot({ item, stacked }: { item: RelayItem; stacked?: boolean }) {
    const mark = item.waiting ? 'waiting' : item.error ? 'failed' : 'done';
    const color = mark === 'waiting' ? 'bg-[#d97706] dark:bg-[#f0a43a]'
        : mark === 'failed' ? 'bg-[#c4314b] dark:bg-[#f48771]' : 'bg-[#2f9e5b] dark:bg-[#4cc27e]';
    return (
        <span className={`h-[7px] w-[7px] flex-shrink-0 rounded-full ${color} ${stacked ? '-ml-[2px] first:ml-0 ring-[1.5px] ring-white dark:ring-[#1e1e1e]' : ''}`}
            data-mark={mark} aria-hidden="true" />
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

/** The violet "N threads ▾" chip and its list of source threads. */
export function ThreadsChip({ items }: { items: RelayItem[] }) {
    const { menuOpen, setMenuOpen, menuRef, menuTriggerRef } = useDismissableMenu();
    return (
        <span className="relative inline-flex" ref={menuRef as React.RefObject<HTMLSpanElement>}>
            <button type="button" ref={menuTriggerRef as React.RefObject<HTMLButtonElement>}
                className="inline-flex items-center gap-1 rounded-md border border-[#d6d1f5] bg-[#f2f1fb] px-1.5 font-medium text-[#5b4bdb] hover:bg-[#e9e6fa] dark:border-[#44407a] dark:bg-[#2a2840] dark:text-[#a59bf8]"
                aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(open => !open)}
                data-testid="threads-chip">
                {items.length} threads
                <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true">
                    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>
            {menuOpen && (
                <div role="menu" className="absolute left-0 top-full z-30 mt-1 w-[320px] max-w-[80vw] rounded-lg border border-[#e3e3e3] bg-white p-1 shadow-lg dark:border-[#3c3c3c] dark:bg-[#252526]"
                    data-testid="threads-chip-menu">
                    {items.map(item => {
                        const title = relayTargetText(item.target);
                        const detail = item.error ?? (item.waiting ? WAITING_LABEL : item.pullRequest);
                        const body = (
                            <>
                                <StatusDot item={item} />
                                <span className="min-w-0 flex-1 truncate" title={title}>{title}</span>
                                {detail && <span className={`flex-shrink-0 text-[12px] ${item.error ? 'text-[#c4314b] dark:text-[#f48771]'
                                    : item.waiting ? 'text-[#b45309] dark:text-[#f0a43a]' : 'text-[#8a8a8a] dark:text-[#7d7d7d]'}`}>{detail}</span>}
                            </>
                        );
                        const rowClass = 'flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-[#1e1e1e] dark:text-[#e0e0e0]';
                        return item.target.href ? (
                            <a key={item.key} role="menuitem" href={item.target.href} onClick={() => setMenuOpen(false)}
                                className={`${rowClass} no-underline hover:bg-[#f2f1fb] dark:hover:bg-[#2a2840]`} data-testid="threads-chip-item">
                                {body}
                            </a>
                        ) : (
                            <div key={item.key} role="menuitem" aria-disabled="true" className={rowClass} data-testid="threads-chip-item">{body}</div>
                        );
                    })}
                </div>
            )}
        </span>
    );
}

export function ThreadBatchRow({ items, chipItems = items, wsId }: {
    /** The results this message carried (opened on the rail). */
    items: RelayItem[];
    /** Every thread the reply covers, including results steered into it later. */
    chipItems?: RelayItem[];
    wsId?: string;
}) {
    const [open, setOpen] = useState(false);
    return (
        <div className={`relay-row py-1 text-[13px] ${open ? 'mb-2' : ''} text-[#616161] dark:text-[#9a9a9a]`} data-testid="thread-batch-row">
            <div className="flex max-w-full items-center gap-1.5">
                <span className="inline-flex flex-shrink-0 items-center" aria-hidden="true">
                    {chipItems.slice(0, 5).map(item => <StatusDot key={item.key} item={item} stacked />)}
                </span>
                <span className="flex-shrink-0">Results from</span>
                <ThreadsChip items={chipItems} />
                <button type="button" aria-expanded={open} aria-label={open ? 'Hide results' : 'Show results'}
                    className="inline-flex bg-transparent p-0.5 text-inherit hover:text-[#1e1e1e] dark:hover:text-[#e0e0e0]"
                    onClick={() => setOpen(value => !value)} data-testid="thread-batch-toggle">
                    <Chevron open={open} />
                </button>
            </div>
            <WaitingQuestions items={items} />
            {open && <RelayRow items={items} wsId={wsId} defaultOpen hideSummary />}
        </div>
    );
}
