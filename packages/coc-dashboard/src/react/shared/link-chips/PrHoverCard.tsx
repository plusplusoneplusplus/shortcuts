/**
 * The pull request hover card, shared by every PR link in the dashboard: PR
 * links in rendered chat markdown, thread row PR chips, and standalone PR
 * chips. It shows the PR's state and title, `owner/repo #12`, the author, age,
 * diff size and file count, and, while the PR is open, its status: CI checks,
 * reviews, and mergeability (conflicts, branch rules / policies, auto-merge).
 * GitHub and Azure DevOps PRs show the same lines.
 *
 * {@link PrCardContent} is the card body. {@link HoverCard} wraps a trigger
 * element (a link) and opens a card beside it after a short hover or on
 * keyboard focus; the card stays open while the pointer is over it.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatRelativeTime } from '../../utils/format';
import { PR_CHIP_STATE_LABELS, type PrChipState } from './linkChipModel';
import type { PrStatusLine, PrStatusTone } from './prStatusModel';

export const HOVER_OPEN_MS = 300;
export const HOVER_CLOSE_MS = 150;
const CARD_WIDTH = 362;

export const HOVER_CARD_CLASS = 'coc-link-chip-card fixed z-[1000] rounded-xl border border-[#e3e1dc] dark:border-[#3d3d3a] bg-white dark:bg-[#2a2a28] shadow-lg text-[13px] leading-normal text-[#555] dark:text-[#bbb] px-3.5 py-2.5';

// ── Icons and colors ─────────────────────────────────────────────────────────

const svgProps = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true } as const;

export function PrStateIcon({ state }: { state: PrChipState | null }) {
    const common = <><circle cx="4" cy="3.5" r="1.6" /><circle cx="4" cy="12.5" r="1.6" /></>;
    if (state === 'merged') {
        return <svg {...svgProps}>{common}<circle cx="12" cy="8" r="1.6" /><path d="M4 5.1v5.8M4 5.1c0 2.5 2 2.9 6.4 2.9" /></svg>;
    }
    if (state === 'closed') {
        return <svg {...svgProps}>{common}<circle cx="12" cy="12.5" r="1.6" /><path d="M4 5.1v5.8M10 3l4 4M14 3l-4 4" /></svg>;
    }
    return <svg {...svgProps}>{common}<circle cx="12" cy="12.5" r="1.6" /><path d="M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.5m1.5-1.6L7.4 4.5 9 6" /></svg>;
}

export const PR_STATE_COLORS: Record<PrChipState, string> = {
    open: 'text-[#1a7f37] dark:text-[#3fb950]',
    draft: 'text-[#6e7781] dark:text-[#8b949e]',
    merged: 'text-[#8250df] dark:text-[#a371f7]',
    closed: 'text-[#cf222e] dark:text-[#f85149]',
};

export const PR_BADGE_COLORS: Record<PrChipState, string> = {
    open: 'bg-[#e6f4ea] dark:bg-[#1a7f37]/20',
    draft: 'bg-[#eaeef2] dark:bg-[#6e7781]/20',
    merged: 'bg-[#efe7fb] dark:bg-[#8250df]/20',
    closed: 'bg-[#fdeaea] dark:bg-[#cf222e]/20',
};

export type CiTone = 'fail' | 'running' | 'pass';

export const CI_TONE: Record<CiTone, string> = {
    fail: 'text-[#cf222e] dark:text-[#f85149]',
    running: 'text-[#9a6700] dark:text-[#d29922]',
    pass: 'text-[#1a7f37] dark:text-[#3fb950]',
};

const CI_DOT: Record<CiTone, string> = {
    fail: 'bg-[#cf222e] dark:bg-[#f85149]',
    running: 'bg-[#d4a72c] dark:bg-[#d29922] animate-pulse',
    pass: 'bg-[#1a7f37] dark:bg-[#3fb950]',
};

const STATUS_TEXT: Record<PrStatusTone, string> = { ...CI_TONE, neutral: 'text-[#6e6e6e] dark:text-[#a0a0a0]' };
const STATUS_DOT: Record<PrStatusTone, string> = {
    fail: CI_DOT.fail,
    running: 'bg-[#d4a72c] dark:bg-[#d29922]',
    pass: CI_DOT.pass,
    neutral: 'bg-[#b0b0b0] dark:bg-[#6a6a6a]',
};

export function StatusRow({ line, testId }: { line: PrStatusLine; testId: string }) {
    return (
        <div className={`flex min-w-0 items-center gap-1.5 text-[12.5px] ${STATUS_TEXT[line.tone]}`} data-testid={testId} data-tone={line.tone}>
            <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${STATUS_DOT[line.tone]}`} />
            <span className="truncate">{line.text}</span>
        </div>
    );
}

// ── Card body ────────────────────────────────────────────────────────────────

/** What a PR hover card shows. Every field but `repoLabel` is optional, so a card can show what is known. */
export interface PrCardInfo {
    /** `owner/repo #12` (GitHub) or `project/repo #12` (Azure DevOps). */
    repoLabel: string;
    title?: string;
    state?: PrChipState | null;
    /** Set when `state` is the last reported one, not freshly read: the pill is outlined. */
    stateNote?: string;
    author?: { name: string; avatarUrl?: string };
    createdAt?: string;
    additions?: number;
    deletions?: number;
    changedFiles?: number;
    ci?: { text: string; tone: CiTone } | null;
    /** Review state, while the PR is open ("Approved by …", "Changes requested …"). */
    review?: PrStatusLine | null;
    /** Mergeability and auto-merge / auto-complete, while the PR is open. */
    merge?: PrStatusLine | null;
    /** A short line shown instead of details, such as "Loading…". */
    message?: string;
}

function Dot() {
    return <span aria-hidden="true">·</span>;
}

export function PrCardContent({ info }: { info: PrCardInfo }) {
    const { title, state, author, createdAt, additions, deletions, changedFiles, ci, review, merge } = info;
    const meta: React.ReactNode[] = [];
    if (author) {
        meta.push(
            <span key="author" className="inline-flex min-w-0 items-center gap-1.5" data-testid="pr-card-author">
                {author.avatarUrl
                    ? <img src={author.avatarUrl} alt="" className="h-[18px] w-[18px] flex-none rounded-full" />
                    : <span aria-hidden="true" className="flex h-[18px] w-[18px] flex-none items-center justify-center rounded-full bg-[#e8e6e1] text-[10px] font-medium text-[#555] dark:bg-[#3d3d3a] dark:text-[#ccc]">{author.name.slice(0, 1).toUpperCase()}</span>}
                <span className="max-w-[180px] truncate">{author.name}</span>
            </span>,
        );
    }
    if (createdAt) {meta.push(<span key="age" className="whitespace-nowrap">{formatRelativeTime(createdAt)}</span>);}
    const hasDiff = additions !== undefined || deletions !== undefined || changedFiles !== undefined;
    const diff = hasDiff && (
        <span className="ml-auto inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px]" data-testid="pr-card-diff">
            {(additions !== undefined || deletions !== undefined) && (
                <span className="inline-flex gap-1">
                    <span className="text-[#1a7f37] dark:text-[#3fb950]">+{(additions ?? 0).toLocaleString()}</span>
                    <span className="text-[#cf222e] dark:text-[#f85149]">−{(deletions ?? 0).toLocaleString()}</span>
                </span>
            )}
            {changedFiles !== undefined && (additions !== undefined || deletions !== undefined) && <Dot />}
            {changedFiles !== undefined && <span>{changedFiles.toLocaleString()} file{changedFiles === 1 ? '' : 's'}</span>}
        </span>
    );
    const pillClass = state
        ? (info.stateNote ? `border border-dashed border-current ${PR_STATE_COLORS[state]}` : `${PR_BADGE_COLORS[state]} ${PR_STATE_COLORS[state]}`)
        : '';
    return (
        <div className="w-[332px] max-w-[80vw]" data-testid="link-chip-pr-card">
            {title && <div className="mb-0.5 text-[14px] font-medium leading-snug text-[#1e1e1e] dark:text-[#e8e6e1]" data-testid="pr-card-title">{title}</div>}
            <div className="text-[12.5px] text-[#848484]">{info.repoLabel}</div>
            {info.message && <div className="mt-1 text-[12.5px] text-[#848484]">{info.message}</div>}
            {meta.length > 0 && (
                <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5" data-testid="pr-card-meta">
                    {/* Each separator sticks to the item after it, so a wrapped line never starts with a dot. */}
                    {meta.map((part, i) => (i === 0 ? part : <span key={`sep-${i}`} className="inline-flex min-w-0 items-center gap-1.5"><Dot />{part}</span>))}
                </div>
            )}
            {(state || ci || diff) && (
                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
                    {state && (
                        <span className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12.5px] ${pillClass}`} data-testid="pr-card-state"
                            title={info.stateNote}>
                            <PrStateIcon state={state} />{PR_CHIP_STATE_LABELS[state]}
                        </span>
                    )}
                    {ci && (
                        <span className={`inline-flex items-center gap-1.5 text-[12.5px] ${CI_TONE[ci.tone]}`} data-testid="pr-card-ci">
                            <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${CI_DOT[ci.tone]}`} />{ci.text}
                        </span>
                    )}
                    {diff}
                </div>
            )}
            {(review || merge) && (
                <div className="mt-1.5 flex flex-col gap-0.5" data-testid="pr-card-status">
                    {review && <StatusRow line={review} testId="pr-card-review" />}
                    {merge && <StatusRow line={merge} testId="pr-card-merge" />}
                </div>
            )}
            {info.stateNote && state && <div className="mt-1 text-[11.5px] text-[#8a8a8a]">State {info.stateNote}.</div>}
        </div>
    );
}

// ── Placement and hover behavior ─────────────────────────────────────────────

export interface CardPlacement {
    top: number;
    left: number;
    above: boolean;
}

/** Below the anchor, or above it when there is no room below; kept inside the window. */
export function placeCard(anchor: HTMLElement): CardPlacement {
    const rect = anchor.getBoundingClientRect();
    const above = rect.bottom + 200 > window.innerHeight && rect.top > 200;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - CARD_WIDTH - 8));
    return { top: above ? rect.top - 6 : rect.bottom + 6, left, above };
}

/** A floating card at `placement`, portaled to the body. */
export const FloatingCard = React.forwardRef<HTMLDivElement, {
    placement: CardPlacement;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    children: React.ReactNode;
}>(function FloatingCard({ placement, onMouseEnter, onMouseLeave, children }, ref) {
    // Never taller than the room between the anchor and the window edge; scroll inside past that.
    const maxHeight = Math.max(120, (placement.above ? placement.top : window.innerHeight - placement.top) - 8);
    return createPortal(
        <div
            ref={ref}
            role="tooltip"
            className={`${HOVER_CARD_CLASS} overflow-y-auto overscroll-contain`}
            style={{ top: placement.top, left: placement.left, maxHeight, ...(placement.above ? { transform: 'translateY(-100%)' } : {}) }}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            onClick={event => event.stopPropagation()}
        >
            {children}
        </div>,
        document.body,
    );
});

/**
 * Wraps a trigger (a link) and shows `card(close)` beside it after a short hover
 * or on focus. The card is built only while open, so its data loads lazily.
 * With `openOnClick`, a click on the trigger opens (or closes) it at once.
 */
export function HoverCard({ card, children, className, testId = 'pr-hover-trigger', openOnClick = false }: {
    card: (close: () => void) => React.ReactNode;
    children: React.ReactNode;
    className?: string;
    testId?: string;
    openOnClick?: boolean;
}) {
    const triggerRef = useRef<HTMLSpanElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    const [placement, setPlacement] = useState<CardPlacement | null>(null);
    const openTimer = useRef<number | undefined>(undefined);
    const closeTimer = useRef<number | undefined>(undefined);

    const clearTimers = useCallback(() => {
        window.clearTimeout(openTimer.current);
        window.clearTimeout(closeTimer.current);
    }, []);
    const scheduleOpen = useCallback(() => {
        clearTimers();
        openTimer.current = window.setTimeout(() => {
            if (triggerRef.current) {setPlacement(placeCard(triggerRef.current));}
        }, HOVER_OPEN_MS);
    }, [clearTimers]);
    const scheduleClose = useCallback(() => {
        clearTimers();
        closeTimer.current = window.setTimeout(() => setPlacement(null), HOVER_CLOSE_MS);
    }, [clearTimers]);

    useEffect(() => clearTimers, [clearTimers]);
    useEffect(() => {
        if (!placement) {return undefined;}
        const close = () => setPlacement(null);
        // A page scroll moves the anchor away, so close; scrolling inside the card (a long list) must not.
        const onScroll = (event: Event) => {
            if (event.target instanceof Node && cardRef.current?.contains(event.target)) {return;}
            close();
        };
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') {close();} };
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('keydown', onKey);
        };
    }, [placement]);

    return (
        <span
            ref={triggerRef}
            className={className ?? 'inline-flex min-w-0 max-w-full'}
            data-testid={testId}
            onMouseEnter={scheduleOpen}
            onMouseLeave={scheduleClose}
            onFocus={scheduleOpen}
            onBlur={scheduleClose}
            onClick={openOnClick ? event => {
                event.stopPropagation();
                clearTimers();
                if (placement) {setPlacement(null);} else if (triggerRef.current) {setPlacement(placeCard(triggerRef.current));}
            } : undefined}
        >
            {children}
            {placement && (
                <FloatingCard ref={cardRef} placement={placement} onMouseEnter={clearTimers} onMouseLeave={scheduleClose}>
                    {card(() => { clearTimers(); setPlacement(null); })}
                </FloatingCard>
            )}
        </span>
    );
}
