/**
 * Link chips — rich chat and pull request links in rendered markdown.
 *
 * {@link useLinkChips} upgrades the `<a>` elements of a rendered message:
 *  - a link to another CoC chat gets a stage icon (bubble, waiting bubble,
 *    spinner, check) and is struck through once the chat is resolved;
 *  - a GitHub / Azure DevOps PR link gets an open / draft / merged / closed
 *    icon, and a bare PR URL is shortened to `repo #12`.
 * Hovering either shows a small card: the chat's stage, open PR count and last
 * activity, or the PR's title, repo, author, age, diff size and state.
 *
 * A PR is looked up through a registered workspace whose remote is the PR's
 * repo; with none, the link stays a plain link.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReposOptional } from '../../contexts/ReposContext';
import type { RepoData } from '../../repos/repoGrouping';
import { formatRelativeTime } from '../../utils/format';
import {
    PR_CHIP_STATE_LABELS,
    chatChipInfo,
    isBareLink,
    parseChatLinkHref,
    parsePrLinkHref,
    prRepoLabel,
    prShortLabel,
    type ChatLinkRef,
    type PrChipState,
    type PrLinkRef,
} from './linkChipModel';
import {
    chatChipKey,
    findWorkspaceForPr,
    loadChatChip,
    loadChatPrCounts,
    loadPrChip,
    prChipKey,
    useLinkChip,
    type ChatChipData,
    type ChatPrCounts,
    type PrChipData,
} from './linkChipData';
import type { ThreadStage } from '../../features/projects-shell/projectsModel';

type ChipRef = ChatLinkRef | PrLinkRef;

interface ChipPortal {
    key: string;
    anchor: HTMLAnchorElement;
    mount: HTMLElement;
    ref: ChipRef;
}

const HOVER_OPEN_MS = 300;
const HOVER_CLOSE_MS = 150;

// ── Icons ────────────────────────────────────────────────────────────────────

const svgProps = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true } as const;

function BubbleIcon({ dots }: { dots?: boolean }) {
    return (
        <svg {...svgProps}>
            <path d="M2.5 8a5.5 5 0 1 1 2.6 4.3L2.5 13.5l.9-2.4A5 5 0 0 1 2.5 8z" />
            {dots && <g fill="currentColor" stroke="none"><circle cx="5.5" cy="8" r=".9" /><circle cx="8" cy="8" r=".9" /><circle cx="10.5" cy="8" r=".9" /></g>}
        </svg>
    );
}

function CheckCircleIcon() {
    return <svg {...svgProps}><circle cx="8" cy="8" r="6.2" /><path d="M5.3 8.2l1.8 1.8 3.6-3.8" /></svg>;
}

function SpinnerIcon() {
    return <svg {...svgProps} className="animate-spin"><path d="M8 1.8a6.2 6.2 0 1 1-6.2 6.2" /></svg>;
}

function EyeIcon() {
    return <svg {...svgProps}><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z" /><circle cx="8" cy="8" r="1.8" /></svg>;
}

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

export function ChatStageIcon({ stage }: { stage: ThreadStage | null }) {
    if (stage === 'resolved') {return <CheckCircleIcon />;}
    if (stage === 'working') {return <SpinnerIcon />;}
    if (stage === 'waiting') {return <BubbleIcon dots />;}
    return <BubbleIcon />;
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

// ── Chip icons (portaled into each link) ─────────────────────────────────────

function ChatChip({ anchor, chatRef }: { anchor: HTMLAnchorElement; chatRef: ChatLinkRef }) {
    const entry = useLinkChip<ChatChipData>(chatChipKey(chatRef), () => loadChatChip(chatRef));
    const stage = entry.status === 'ready' ? entry.value.info.stage : null;
    useEffect(() => {
        anchor.classList.toggle('coc-link-chip-resolved', stage === 'resolved');
        anchor.dataset.linkChipState = stage ?? '';
    }, [anchor, stage]);
    return <ChatStageIcon stage={stage} />;
}

function PrChip({ anchor, prRef, repo }: { anchor: HTMLAnchorElement; prRef: PrLinkRef; repo: RepoData | null }) {
    const entry = useLinkChip<PrChipData>(repo ? prChipKey(prRef) : null, () => loadPrChip(prRef, repo as RepoData));
    const state = entry.status === 'ready' ? entry.value.state : null;
    useEffect(() => {
        anchor.classList.toggle('coc-link-chip-resolved', state === 'closed');
        anchor.dataset.linkChipState = state ?? '';
    }, [anchor, state]);
    return <span className={state ? PR_STATE_COLORS[state] : 'text-[#6e7781] dark:text-[#8b949e]'}><PrStateIcon state={state} /></span>;
}

// ── Hover cards ──────────────────────────────────────────────────────────────

function ChatHoverCard({ chatRef, repos }: { chatRef: ChatLinkRef; repos: readonly RepoData[] }) {
    const entry = useLinkChip<ChatChipData>(chatChipKey(chatRef), () => loadChatChip(chatRef));
    const workspaceId = entry.status === 'ready' ? entry.value.workspaceId : undefined;
    const hasRepo = !!workspaceId && repos.some(r => r?.workspace?.id === workspaceId);
    const prs = useLinkChip<ChatPrCounts>(
        hasRepo ? `chat-prs:${chatChipKey(chatRef)}` : null,
        () => loadChatPrCounts(chatRef, workspaceId as string, repos),
    );
    if (entry.status === 'loading') {return <span className="text-[#848484]">Loading…</span>;}
    if (entry.status === 'error') {return <span className="text-[#848484]">Chat unavailable</span>;}
    const counts = prs.status === 'ready' ? prs.value : null;
    // A finished chat with PRs is "Ready for review", as in the Projects Threads tab.
    const info = counts ? chatChipInfo(entry.value.process, counts.total) : entry.value.info;
    const parts: React.ReactNode[] = [
        <span key="stage" className="inline-flex items-center gap-1.5">
            <span className="text-[#2563c9] dark:text-[#7aa7f0]">{info.stage === 'review' ? <EyeIcon /> : <ChatStageIcon stage={info.stage} />}</span>
            {info.label}
        </span>,
    ];
    if (counts && counts.total > 0) {
        parts.push(
            <span key="prs" className="inline-flex items-center gap-1">
                <span className={PR_STATE_COLORS[counts.open > 0 ? 'open' : 'merged']}><PrStateIcon state={counts.open > 0 ? 'open' : 'merged'} /></span>
                {counts.open > 0 ? `${counts.open} open` : `${counts.total} PR${counts.total === 1 ? '' : 's'}`}
            </span>,
        );
    }
    if (info.activityAt) {parts.push(<span key="age">{formatRelativeTime(info.activityAt)}</span>);}
    return (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap" data-testid="link-chip-chat-card">
            {parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={`sep-${i}`} aria-hidden="true">·</span>, part]))}
        </span>
    );
}

function PrHoverCard({ prRef, repo }: { prRef: PrLinkRef; repo: RepoData | null }) {
    const entry = useLinkChip<PrChipData>(repo ? prChipKey(prRef) : null, () => loadPrChip(prRef, repo as RepoData));
    if (!repo) {
        return <div className="text-[#848484]">{prRepoLabel(prRef)}<div className="text-xs mt-1">This repository isn't added to CoC, so its status isn't shown.</div></div>;
    }
    if (entry.status === 'loading') {return <div className="text-[#848484]">{prRepoLabel(prRef)} · Loading…</div>;}
    if (entry.status === 'error') {return <div className="text-[#848484]">{prRepoLabel(prRef)} · Status unavailable</div>;}
    const { pr, state, createdAt } = entry.value;
    const author = pr.author?.displayName;
    const stats = pr.diffStats;
    return (
        <div className="w-[320px] max-w-[80vw]" data-testid="link-chip-pr-card">
            <div className="text-[15px] font-medium text-[#1e1e1e] dark:text-[#e8e6e1] leading-snug mb-1">{pr.title}</div>
            <div>{prRepoLabel(prRef)}</div>
            <div className="flex flex-wrap items-center gap-1">
                {author && (
                    <span className="inline-flex items-center gap-1.5">
                        {pr.author?.avatarUrl
                            ? <img src={pr.author.avatarUrl} alt="" className="w-[18px] h-[18px] rounded-full" />
                            : null}
                        {author}
                    </span>
                )}
                {createdAt && <><span aria-hidden="true">·</span><span>{formatRelativeTime(createdAt)}</span></>}
                {stats && (
                    <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#1a7f37] dark:text-[#3fb950]">+{stats.additions}</span>
                        <span className="text-[#cf222e] dark:text-[#f85149]">−{stats.deletions}</span>
                        <span aria-hidden="true">·</span>
                        <span>{stats.changedFiles} file{stats.changedFiles === 1 ? '' : 's'}</span>
                    </>
                )}
            </div>
            <span className={`inline-flex items-center gap-1 mt-2 px-2 py-0.5 rounded-md text-[13px] ${PR_BADGE_COLORS[state]} ${PR_STATE_COLORS[state]}`}>
                <PrStateIcon state={state} />{PR_CHIP_STATE_LABELS[state]}
            </span>
        </div>
    );
}

interface HoverState {
    portal: ChipPortal;
    top: number;
    left: number;
    above: boolean;
}

function placeCard(anchor: HTMLElement): Pick<HoverState, 'top' | 'left' | 'above'> {
    const rect = anchor.getBoundingClientRect();
    const above = rect.bottom + 200 > window.innerHeight && rect.top > 200;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 348));
    return { top: above ? rect.top - 6 : rect.bottom + 6, left, above };
}

// ── Hook ─────────────────────────────────────────────────────────────────────

function classify(anchor: HTMLAnchorElement): ChipRef | null {
    const href = anchor.getAttribute('href');
    return parseChatLinkHref(href) ?? parsePrLinkHref(href);
}

/**
 * Upgrades chat and PR links inside `containerRef` after each `html` change.
 * Returns the portals (chip icons + hover card) for the caller to render.
 */
export function useLinkChips(containerRef: React.RefObject<HTMLElement | null>, html: string, enabled = true): React.ReactNode {
    const repos = useReposOptional()?.repos ?? EMPTY_REPOS;
    const [portals, setPortals] = useState<ChipPortal[]>([]);
    const [hover, setHover] = useState<HoverState | null>(null);
    const openTimer = useRef<number | undefined>(undefined);
    const closeTimer = useRef<number | undefined>(undefined);

    useEffect(() => {
        const container = containerRef.current;
        if (!container || !enabled) {
            setPortals([]);
            return undefined;
        }
        const next: ChipPortal[] = [];
        container.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((anchor, index) => {
            // A link wrapping an image or a code span stays as it is.
            if (anchor.querySelector('img, code, pre')) {return;}
            const ref = classify(anchor);
            if (!ref) {return;}
            if (ref.kind === 'pr' && isBareLink(anchor.textContent ?? '', anchor.getAttribute('href') ?? '')) {
                anchor.textContent = prShortLabel(ref);
                anchor.title = ref.url;
            }
            anchor.classList.add('coc-link-chip', ref.kind === 'pr' ? 'coc-link-chip-pr' : 'coc-link-chip-chat');
            const mount = document.createElement('span');
            mount.className = 'coc-link-chip-icon';
            anchor.prepend(mount);
            next.push({ key: `${index}:${anchor.getAttribute('href')}`, anchor, mount, ref });
        });
        setPortals(next);
        return () => {
            for (const { mount } of next) {mount.remove();}
        };
    }, [containerRef, html, enabled]);

    const clearTimers = useCallback(() => {
        window.clearTimeout(openTimer.current);
        window.clearTimeout(closeTimer.current);
    }, []);

    const scheduleClose = useCallback(() => {
        window.clearTimeout(openTimer.current);
        window.clearTimeout(closeTimer.current);
        closeTimer.current = window.setTimeout(() => setHover(null), HOVER_CLOSE_MS);
    }, []);

    useEffect(() => {
        if (portals.length === 0) {return undefined;}
        const cleanups = portals.map(portal => {
            const enter = () => {
                clearTimers();
                openTimer.current = window.setTimeout(() => setHover({ portal, ...placeCard(portal.anchor) }), HOVER_OPEN_MS);
            };
            portal.anchor.addEventListener('mouseenter', enter);
            portal.anchor.addEventListener('mouseleave', scheduleClose);
            portal.anchor.addEventListener('focus', enter);
            portal.anchor.addEventListener('blur', scheduleClose);
            return () => {
                portal.anchor.removeEventListener('mouseenter', enter);
                portal.anchor.removeEventListener('mouseleave', scheduleClose);
                portal.anchor.removeEventListener('focus', enter);
                portal.anchor.removeEventListener('blur', scheduleClose);
            };
        });
        return () => {
            cleanups.forEach(cleanup => cleanup());
            clearTimers();
            setHover(null);
        };
    }, [portals, clearTimers, scheduleClose]);

    useEffect(() => {
        if (!hover) {return undefined;}
        const close = () => setHover(null);
        window.addEventListener('scroll', close, true);
        return () => window.removeEventListener('scroll', close, true);
    }, [hover]);

    const prRepo = (ref: PrLinkRef) => findWorkspaceForPr(ref, repos);

    return (
        <>
            {portals.map(({ key, anchor, mount, ref }) => createPortal(
                ref.kind === 'chat'
                    ? <ChatChip key={key} anchor={anchor} chatRef={ref} />
                    : <PrChip key={key} anchor={anchor} prRef={ref} repo={prRepo(ref)} />,
                mount,
            ))}
            {hover && createPortal(
                <div
                    role="tooltip"
                    className="coc-link-chip-card fixed z-[1000] rounded-xl border border-[#e3e1dc] dark:border-[#3d3d3a] bg-white dark:bg-[#2a2a28] shadow-lg text-[13px] leading-normal text-[#555] dark:text-[#bbb] px-3.5 py-2.5"
                    style={{ top: hover.top, left: hover.left, ...(hover.above ? { transform: 'translateY(-100%)' } : {}) }}
                    onMouseEnter={clearTimers}
                    onMouseLeave={scheduleClose}
                >
                    {hover.portal.ref.kind === 'chat'
                        ? <ChatHoverCard chatRef={hover.portal.ref} repos={repos} />
                        : <PrHoverCard prRef={hover.portal.ref} repo={prRepo(hover.portal.ref)} />}
                </div>,
                document.body,
            )}
        </>
    );
}

const EMPTY_REPOS: RepoData[] = [];
