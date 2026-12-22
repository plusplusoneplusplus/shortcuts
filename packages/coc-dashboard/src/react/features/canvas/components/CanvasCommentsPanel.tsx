/**
 * CanvasCommentsPanel — the Comments rail beside an artifact (toggled from the header): the comment being written,
 * the open and sent comments in document order, resolved ones folded under "Resolved (N)", the "+" for a
 * whole-document comment and the batch "Send N to AI" action.
 *
 * The active comment is the one whose highlight was clicked; hovering a card reports its id so the panel can light up
 * its text.
 */

import { useEffect, useRef, useState } from 'react';
import type { CanvasComment, UpdateCanvasCommentRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { CommentCard } from '../../../tasks/comments/CommentCard';
import { CloseIcon, CommentIcon, ICON_BTN_CLASS } from './icons';
import { tr } from '../../../../i18n';

export interface CanvasCommentsPanelProps {
    comments: CanvasComment[];
    openComments: CanvasComment[];
    sending: boolean;
    /** Omitted when the host has no follow-up path (e.g. the pop-out window). */
    onSend?: () => void;
    onDelete: (commentId: string) => void;
    onUpdate: (commentId: string, request: UpdateCanvasCommentRequest) => void;
    onReply: (commentId: string, text: string) => void;
    /** The quote of the comment being written ('' = whole document), or null. */
    commentAnchor: string | null;
    commentDraft: string;
    onCommentDraftChange: (text: string) => void;
    onSubmitComment: () => void;
    onCancelComment: () => void;
    /** Omitted while comments are read-only (an older version is shown). */
    onStartDocumentComment?: () => void;
    activeId: string | null;
    onActivate: (commentId: string | null) => void;
    onHover: (commentId: string | null) => void;
    onClose: () => void;
}

export function CanvasCommentsPanel({
    comments, openComments, sending, onSend, onDelete, onUpdate, onReply,
    commentAnchor, commentDraft, onCommentDraftChange, onSubmitComment, onCancelComment, onStartDocumentComment,
    activeId, onActivate, onHover, onClose,
}: CanvasCommentsPanelProps) {
    const [showResolved, setShowResolved] = useState(false);
    const listRef = useRef<HTMLDivElement>(null);
    const unresolved = comments.filter(c => c.status !== 'resolved');
    const resolved = comments.filter(c => c.status === 'resolved');

    // A highlight clicked in the document brings its card into view.
    useEffect(() => {
        if (!activeId) return;
        if (resolved.some(c => c.id === activeId)) setShowResolved(true);
        const card = listRef.current?.querySelector(`[data-comment-card="${CSS.escape(activeId)}"]`);
        if (card && 'scrollIntoView' in card) (card as HTMLElement).scrollIntoView({ block: 'nearest' });
    }, [activeId]); // eslint-disable-line react-hooks/exhaustive-deps

    const card = (comment: CanvasComment) => (
        <div
            key={comment.id}
            data-testid={`canvas-comment-${comment.id}`}
            data-comment-card={comment.id}
            onMouseEnter={() => onHover(comment.id)}
            onMouseLeave={() => onHover(null)}
        >
            <CommentCard
                comment={{ ...comment, author: tr('canvas.you') }}
                selected={comment.id === activeId}
                onClick={() => onActivate(comment.id === activeId ? null : comment.id)}
                onDelete={() => onDelete(comment.id)}
                onEdit={text => onUpdate(comment.id, { comment: text })}
                onResolve={() => onUpdate(comment.id, { status: 'resolved' })}
                onUnresolve={() => onUpdate(comment.id, { status: 'open' })}
                onReply={text => onReply(comment.id, text)}
            />
        </div>
    );

    return (
        <aside
            className="flex flex-col w-72 max-w-[45%] shrink-0 min-h-0 border-l border-[#e0e0e0] dark:border-[#474749] bg-[#f5f5f5] dark:bg-[#252526]"
            data-testid="canvas-panel-comments"
        >
            <div className="flex items-center gap-1.5 px-3 py-2 text-[12px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                <span className="flex-1 truncate">{tr('canvas.comments')}</span>
                {onSend && openComments.length > 0 && (
                    <button
                        type="button"
                        className="px-2 py-0.5 rounded text-[11px] font-semibold text-white bg-[#5b4bdb] hover:bg-[#4a3bcc] dark:bg-[#8577f5] disabled:opacity-40"
                        disabled={sending}
                        onClick={onSend}
                        data-testid="canvas-panel-send-comments"
                    >
                        {sending ? tr('canvas.sending') : tr('canvas.sendCountToAi', { count: openComments.length })}
                    </button>
                )}
                {onStartDocumentComment && (
                    <button type="button" className={ICON_BTN_CLASS} onClick={onStartDocumentComment}
                        aria-label={tr('canvas.commentOnTheWholeDocument')} title={tr('canvas.commentOnTheWholeDocument')}
                        data-testid="canvas-panel-add-document-comment">
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                        </svg>
                    </button>
                )}
                <button type="button" className={ICON_BTN_CLASS} onClick={onClose} aria-label={tr('canvas.hideComments')} title={tr('canvas.hideComments')}
                    data-testid="canvas-panel-comments-close">
                    <CloseIcon />
                </button>
            </div>

            <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-1.5 px-2 pb-2">
                {commentAnchor !== null && (
                    <div className="rounded-md border border-[#5b4bdb] dark:border-[#8577f5] bg-white dark:bg-[#1e1e1e] p-2" data-testid="canvas-panel-comment-compose">
                        {commentAnchor && (
                            <div className="text-[11px] italic text-[#848484] border-l-2 border-amber-400 pl-1.5 mb-1.5 line-clamp-2">“{commentAnchor}”</div>
                        )}
                        <textarea
                            className="w-full text-[12px] p-1 rounded bg-transparent outline-none resize-none"
                            rows={2}
                            placeholder={commentAnchor ? tr('canvas.addAComment') : tr('canvas.commentOnTheWholeDocument2')}
                            autoFocus
                            value={commentDraft}
                            onChange={e => onCommentDraftChange(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSubmitComment(); }
                                if (e.key === 'Escape') onCancelComment();
                            }}
                            data-testid="canvas-panel-comment-input"
                        />
                        <div className="flex justify-end gap-2 mt-1">
                            <button type="button" className="text-[11px] px-2 py-0.5 rounded text-[#616161] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]"
                                onClick={onCancelComment}>
                                {tr('common.cancel')}
                            </button>
                            <button
                                type="button"
                                className="text-[11px] px-2 py-0.5 rounded font-semibold text-white bg-[#5b4bdb] hover:bg-[#4a3bcc] dark:bg-[#8577f5] disabled:opacity-40"
                                disabled={!commentDraft.trim()}
                                onClick={onSubmitComment}
                                data-testid="canvas-panel-comment-submit"
                            >
                                {tr('canvas.comment')}
                            </button>
                        </div>
                    </div>
                )}

                {unresolved.map(card)}

                {comments.length === 0 && commentAnchor === null && (
                    <div className="flex flex-col items-center justify-center gap-2 py-10 text-[12px] text-[#848484]" data-testid="canvas-panel-comments-empty">
                        <CommentIcon />
                        <span>{tr('canvas.noCommentsYet')}</span>
                        <span className="text-[11px] text-center px-4">{tr('canvas.selectTextToCommentOnIt')}</span>
                    </div>
                )}

                {resolved.length > 0 && (
                    <>
                        <button
                            type="button"
                            className="self-start px-1 py-1 text-[11px] text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]"
                            onClick={() => setShowResolved(v => !v)}
                            aria-expanded={showResolved}
                            data-testid="canvas-panel-resolved-toggle"
                        >
                            {showResolved ? tr('canvas.resolvedCount', { count: resolved.length }) : tr('canvas.resolvedCount2', { count: resolved.length })}
                        </button>
                        {showResolved && resolved.map(card)}
                    </>
                )}
            </div>
        </aside>
    );
}
