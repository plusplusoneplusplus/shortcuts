import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PageComment } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import type { BrowserCommentDraft, BrowserPinsCommand, BrowserPinsReport } from './browser-annotation';
import type { BrowserDemoOwner } from './browser-bridge';
import { pageCommentAddress, pageCommentPage, pageCommentPins, usePageComments } from './page-comments';
import { PageCommentsRail } from './PageCommentsRail';
import { tr } from '../../../i18n';

/** How often pins report clicks and missing elements. */
export const PIN_POLL_MS = 700;

export interface BrowserPageCommentsOptions {
    client: CocClient;
    /** The chat the comments belong to; null before it starts. */
    owner: BrowserDemoOwner | null;
    /** The loaded page; undefined while there is none to comment on. */
    url: string | undefined;
    /** Changes with every document. */
    documentKey: string;
    /** The page is in view. */
    shown: boolean;
    showPins?: (command: BrowserPinsCommand) => Promise<BrowserPinsReport>;
    navigate: (url: string) => void;
}

export interface BrowserPageComments {
    /** Undefined without a chat. */
    onComment?: (draft: BrowserCommentDraft) => Promise<void>;
    /** Shows and hides the list; null when there are no comments. */
    toggle: ReactNode;
    rail: ReactNode;
}

/** A browser tab's saved comments: the list, and their pins on the page. */
export function useBrowserPageComments({ client, owner, url, documentKey, shown, showPins, navigate }: BrowserPageCommentsOptions): BrowserPageComments {
    const store = usePageComments(client, owner);
    const { comments } = store;
    const [open, setOpen] = useState(false);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
    const reveal = useRef<string | null>(null);
    const chat = owner && `${owner.workspaceId}/${owner.processId}`;
    useEffect(() => { setOpen(false); setActiveId(null); setGone(new Set()); reveal.current = null; }, [chat]);

    const page = pageCommentPage(url);
    const pins = useMemo(() => pageCommentPins(comments, page, activeId), [comments, page, activeId]);
    const show = useRef(showPins);
    show.current = showPins;
    const canShow = Boolean(showPins && url && shown);
    // The same pins in a new document must be drawn again.
    const pinsKey = JSON.stringify(pins);
    useEffect(() => {
        if (!canShow) return;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const draw = async () => {
            const target = reveal.current && pins.some(pin => pin.id === reveal.current) ? reveal.current : undefined;
            try {
                const report = await show.current!({ pins, ...(target ? { reveal: target } : {}) });
                if (stopped) return;
                if (target && reveal.current === target) reveal.current = null;
                setGone(current => current.size === report.gone.length && report.gone.every(id => current.has(id)) ? current : new Set(report.gone));
                const clicked = report.clicked.at(-1);
                if (clicked) { setActiveId(clicked); setOpen(true); }
            } catch { /* The page went away; the next document draws again. */ }
            if (!stopped && pins.length) timer = setTimeout(() => { void draw(); }, PIN_POLL_MS);
        };
        void draw();
        return () => { stopped = true; clearTimeout(timer); };
    }, [canShow, documentKey, pinsKey]);

    const select = (comment: PageComment) => {
        if (comment.id === activeId) { setActiveId(null); return; }
        reveal.current = comment.id;
        setActiveId(comment.id);
        const at = comment.selection.page.url;
        if (pageCommentPage(at) !== page) navigate(pageCommentAddress(at, url));
    };

    const waiting = comments.filter(c => c.status !== 'resolved').length;
    return {
        onComment: owner ? async ({ sendNow, selection, ...draft }) => {
            const comment = await store.create({ ...draft, selection });
            setOpen(true);
            if (sendNow) await store.send([comment.id]);
        } : undefined,
        toggle: comments.length > 0 ? (
            <button type="button" aria-pressed={open} onClick={() => setOpen(value => !value)} data-testid="page-comments-toggle"
                className="shrink-0 rounded-lg border border-black/10 px-2 py-1 text-xs hover:bg-black/5 aria-pressed:bg-black/5 dark:border-white/15 dark:hover:bg-white/10 dark:aria-pressed:bg-white/10">
                {tr('shared.comments')}{' '}{waiting > 0 && <span className="font-semibold">{waiting}</span>}
            </button>
        ) : null,
        rail: open && comments.length > 0 ? (
            <PageCommentsRail store={store} page={page} gone={gone} activeId={activeId} onSelect={select} onClose={() => setOpen(false)} />
        ) : null,
    };
}
