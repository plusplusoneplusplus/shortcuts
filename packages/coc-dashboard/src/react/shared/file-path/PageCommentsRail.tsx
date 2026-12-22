/** The comments saved on web pages for one chat, beside the browser page: this page's first, then other pages'. */
import { useEffect, useRef, useState } from 'react';
import type { PageComment } from '@plusplusoneplusplus/coc-shared/coc';
import { CommentCard } from '../../tasks/comments/CommentCard';
import { cn } from '../../ui';
import { pageCommentPage, type PageComments } from './page-comments';
import { tr } from '../../../i18n';

export interface PageCommentsRailProps {
    store: PageComments;
    /** The open page (see `pageCommentPage`). */
    page: string;
    /** Comments on this page whose element is not there now. */
    gone: ReadonlySet<string>;
    activeId: string | null;
    onSelect(comment: PageComment): void;
    onClose(): void;
}

function targetLabel({ selection }: PageComment): string {
    if (selection.kind === 'area' || !selection.element) return tr('shared.area');
    const { tag, text } = selection.element;
    return text.trim() ? `${tag} · ${text.trim().replace(/\s+/g, ' ')}` : tag;
}

function Badge({ comment, gone }: { comment: PageComment; gone: boolean }) {
    const fixed = comment.status === 'fixed', resolved = comment.status === 'resolved';
    const note = gone ? tr('shared.elementIsGone') : fixed ? tr('shared.fixed') : comment.status === 'sent' ? tr('shared.sent') : null;
    return <>
        <span className={cn('inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white',
            gone || resolved ? 'bg-[#8a8a8a]' : fixed ? 'bg-[#1a7f4b]' : 'bg-[#5b4bdb]')}>{comment.number}</span>
        <span className="min-w-0 truncate text-[10px] text-[#848484]">{targetLabel(comment)}</span>
        {note && <span className={cn('shrink-0 text-[10px] font-medium', !gone && fixed ? 'text-[#1a7f4b] dark:text-[#4cc38a]' : 'text-[#848484]')}>{note}</span>}
    </>;
}

/** What a comment pointed at, for one whose element is gone. */
function Screenshot({ comment, load }: { comment: PageComment; load: PageComments['loadImage'] }) {
    const [image, setImage] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    if (image) return <img src={image} alt={tr('shared.screenshotOfCommentNumber', { number: comment.number })} className="max-w-full rounded border border-[#e0e0e0] dark:border-[#3c3c3c]" />;
    return (
        <button type="button" className="self-start px-1 text-[11px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]"
            onClick={() => { void load(comment.id).then(url => { if (url) setImage(url); else setFailed(true); }, () => setFailed(true)); }}>
            {failed ? tr('shared.screenshotUnavailableRetry') : tr('shared.showScreenshot')}
        </button>
    );
}

export function PageCommentsRail({ store, page, gone, activeId, onSelect, onClose }: PageCommentsRailProps) {
    const [showResolved, setShowResolved] = useState(false);
    const list = useRef<HTMLDivElement>(null);
    const { comments, sending } = store;
    const open = comments.filter(c => c.status === 'open');
    const resolved = comments.filter(c => c.status === 'resolved');
    const groups = new Map<string, PageComment[]>([[page, []]]);
    for (const comment of comments) {
        if (comment.status === 'resolved') continue;
        const at = pageCommentPage(comment.selection.page.url);
        groups.set(at, [...groups.get(at) ?? [], comment]);
    }

    useEffect(() => {
        if (!activeId) return;
        const card = list.current?.querySelector(`[data-comment-card="${CSS.escape(activeId)}"]`);
        if (card && 'scrollIntoView' in card) card.scrollIntoView({ block: 'nearest' });
    }, [activeId]);

    const card = (comment: PageComment) => (
        <div key={comment.id} data-comment-card={comment.id} className="flex flex-col gap-1">
            <CommentCard
                comment={comment}
                badge={<Badge comment={comment} gone={gone.has(comment.id)} />}
                selected={comment.id === activeId}
                onClick={() => onSelect(comment)}
                onDelete={() => { void store.remove(comment.id); }}
                onEdit={text => { void store.update(comment.id, { comment: text, status: 'open' }); }}
                onResolve={() => { void store.update(comment.id, { status: 'resolved' }); }}
                onUnresolve={() => { void store.update(comment.id, { status: 'open' }); }}
                onReply={text => { void store.reply(comment.id, text); }}
            />
            {gone.has(comment.id) && comment.hasImage && <Screenshot comment={comment} load={store.loadImage} />}
        </div>
    );

    return (
        <aside className="flex min-h-0 w-72 max-w-[55%] shrink-0 flex-col border-l border-[#e0e0e0] bg-[#f5f5f5] dark:border-[#474749] dark:bg-[#252526]"
            aria-label={tr('shared.pageComments')} data-testid="page-comments-rail">
            <div className="flex items-center gap-1.5 px-3 py-2 text-[12px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                <span className="flex-1 truncate">{tr('shared.comments')}</span>
                {open.length > 0 && (
                    <button type="button" disabled={sending} onClick={() => { void store.send(); }}
                        className="rounded bg-[#5b4bdb] px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-[#4a3bcc] disabled:opacity-40 dark:bg-[#8577f5]">
                        {sending ? tr('shared.sending') : tr('shared.sendCountToAi', { count: open.length })}
                    </button>
                )}
                <button type="button" aria-label={tr('shared.hideComments')} title={tr('shared.hideComments')} onClick={onClose}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-[#616161] hover:bg-black/[0.06] dark:text-[#cccccc] dark:hover:bg-white/[0.08]">×</button>
            </div>
            {store.error && <div role="alert" className="px-3 pb-2 text-[11px] text-[#a1260d] dark:text-[#f48771]">{store.error}</div>}
            <div ref={list} className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain px-2 pb-2">
                {[...groups].map(([at, items]) => items.length > 0 && (
                    <section key={at} className="flex flex-col gap-1.5" aria-label={at}>
                        {at !== page && <h3 className="truncate px-1 pt-1 font-mono text-[10px] text-[#848484]" title={at}>{at}</h3>}
                        {items.map(card)}
                    </section>
                ))}
                {resolved.length > 0 && <>
                    <button type="button" aria-expanded={showResolved} onClick={() => setShowResolved(value => !value)}
                        className="self-start px-1 py-1 text-[11px] text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]">
                        {showResolved ? tr('shared.resolvedCount', { count: resolved.length }) : tr('shared.resolvedCount2', { count: resolved.length })}
                    </button>
                    {showResolved && resolved.map(card)}
                </>}
            </div>
        </aside>
    );
}
