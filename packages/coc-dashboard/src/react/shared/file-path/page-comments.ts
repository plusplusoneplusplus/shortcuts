import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CreatePageCommentRequest, PageComment, UpdatePageCommentRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import { commentsApi } from '../../api/comments';
import { startLiveRead } from '../../api/liveRead';
import { changeConcerns } from '../../api/serverChanges';
import type { BrowserPin } from './browser-annotation';
import type { BrowserDemoOwner } from './browser-bridge';

const isLoopback = (host: string) => /^(localhost|127(\.\d+){3}|\[::1\]|.+\.localhost)$/i.test(host);

function parse(url: string | undefined): URL | null {
    try { return url ? new URL(url) : null; } catch { return null; }
}

/**
 * What page a comment is on: its path, plus the host unless it is a local dev server, whose port changes between runs.
 * A `#/route` belongs to the path; any other fragment and the query do not.
 */
export function pageCommentPage(url: string | undefined): string {
    const page = parse(url);
    if (!page) return '';
    return `${isLoopback(page.hostname) ? '' : page.host}${page.pathname}${page.hash.startsWith('#/') ? page.hash : ''}`;
}

/** The address of a comment's page, on the dev server that is open now when both are local. */
export function pageCommentAddress(commentUrl: string, currentUrl: string | undefined): string {
    const page = parse(commentUrl), current = parse(currentUrl);
    return page && current && isLoopback(page.hostname) && isLoopback(current.hostname)
        ? current.origin + page.pathname + page.search + page.hash : commentUrl;
}

/** The pins to draw on `page`: every comment there that is not resolved. */
export function pageCommentPins(comments: readonly PageComment[], page: string, activeId: string | null): BrowserPin[] {
    return comments.filter(c => c.status !== 'resolved' && pageCommentPage(c.selection.page.url) === page).map(c => {
        const { element, rect } = c.selection;
        return {
            id: c.id, number: c.number, state: c.status as BrowserPin['state'], ...(c.id === activeId ? { active: true } : {}),
            target: c.selection.kind === 'element' && element
                ? { selector: element.selector, shadowHosts: element.shadowHosts, tag: element.tag, text: element.text }
                : { x: rect.x + (c.scroll?.x ?? 0), y: rect.y + (c.scroll?.y ?? 0), width: rect.width, height: rect.height },
        };
    });
}

const POLL_MS = 15_000;
const SIGNALLED_POLL_MS = 60_000;

export interface PageComments {
    comments: PageComment[];
    error: string | null;
    sending: boolean;
    /** Rejects when the comment is not saved. */
    create(request: CreatePageCommentRequest): Promise<PageComment>;
    update(id: string, request: UpdatePageCommentRequest): Promise<void>;
    remove(id: string): Promise<void>;
    reply(id: string, text: string): Promise<void>;
    /** Send these open comments to the chat, or all of them. */
    send(ids?: string[]): Promise<void>;
    loadImage(id: string): Promise<string | undefined>;
}

/** One chat's saved page comments, live. */
export function usePageComments(client: CocClient, owner: BrowserDemoOwner | null): PageComments {
    const workspaceId = owner?.workspaceId ?? '';
    const chatId = owner?.processId ?? '';
    const [loaded, setLoaded] = useState<{ key: object; comments: PageComment[] } | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [sending, setSending] = useState(false);
    const key = useMemo(() => ({}), [client, workspaceId, chatId]);
    const keyRef = useRef(key);
    keyRef.current = key;
    const refresh = useRef<() => void>(() => {});

    useEffect(() => {
        setError(null);
        setSending(false);
        if (!workspaceId || !chatId) return;
        const live = startLiveRead({
            everyMs: POLL_MS,
            signals: {
                client, topics: ['comments'], everyMs: SIGNALLED_POLL_MS,
                concerns: (workspaces, ids) => changeConcerns(workspaces, workspaceId) && (ids.length === 0 || ids.includes(chatId)),
            },
            // An older server has no page comments.
            read: () => commentsApi(client).list(workspaceId, 'page', chatId)
                .then(comments => { if (keyRef.current === key) setLoaded({ key, comments }); }, () => {}),
        });
        refresh.current = live.refresh;
        return () => { refresh.current = () => {}; live.stop(); };
    }, [client, workspaceId, chatId, key]);

    const change = useCallback((next: (comments: PageComment[]) => PageComment[]) => {
        if (keyRef.current === key) setLoaded(current => ({ key, comments: next(current?.key === key ? current.comments : []) }));
        // A read that started before the change must not undo it.
        refresh.current();
    }, [key]);
    const run = useCallback(async (operation: () => Promise<void>) => {
        setError(null);
        try { await operation(); } catch (failure) {
            if (keyRef.current === key) setError(failure instanceof Error ? failure.message : String(failure));
        }
    }, [key]);

    const actions = useMemo(() => {
        const api = () => commentsApi(client);
        return {
            async create(request: CreatePageCommentRequest) {
                const comment = await api().create(workspaceId, 'page', chatId, request);
                change(comments => [...comments.filter(c => c.id !== comment.id), comment]);
                return comment;
            },
            update: (id: string, request: UpdatePageCommentRequest) => run(async () => {
                const updated = await api().update(workspaceId, 'page', chatId, id, request);
                change(comments => comments.map(c => c.id === id ? updated : c));
            }),
            remove: (id: string) => run(async () => {
                await api().delete(workspaceId, 'page', chatId, id);
                change(comments => comments.filter(c => c.id !== id));
            }),
            reply: (id: string, text: string) => run(async () => {
                await api().addReply(workspaceId, 'page', chatId, id, { text, author: 'You' });
                // The reply can reopen the comment, so read it back.
                refresh.current();
            }),
            send: async (ids?: string[]) => {
                setSending(true);
                await run(async () => {
                    await api().resolve(workspaceId, 'page', chatId, ids ? { commentIds: ids } : {});
                    refresh.current();
                });
                if (keyRef.current === key) setSending(false);
            },
            loadImage: async (id: string) => (await api().get(workspaceId, 'page', chatId, id)).image,
        };
    }, [client, workspaceId, chatId, key, change, run]);

    return { comments: loaded?.key === key ? loaded.comments : NO_COMMENTS, error, sending, ...actions };
}

const NO_COMMENTS: PageComment[] = [];
