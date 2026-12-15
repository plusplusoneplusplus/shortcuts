/**
 * CanvasCommentsPanel — the anchored-comment list at the bottom of the panel
 * (the shared comment card), with the batch "Send N to AI" action for the
 * still-open comments.
 */

import type { CanvasComment, UpdateCanvasCommentRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { CommentCard } from '../../../tasks/comments/CommentCard';

export interface CanvasCommentsPanelProps {
    comments: CanvasComment[];
    openComments: CanvasComment[];
    sending: boolean;
    /** Omitted when the host has no follow-up path (e.g. the pop-out window). */
    onSend?: () => void;
    onDelete: (commentId: string) => void;
    onUpdate: (commentId: string, request: UpdateCanvasCommentRequest) => void;
    onReply: (commentId: string, text: string) => void;
}

export function CanvasCommentsPanel({ comments, openComments, sending, onSend, onDelete, onUpdate, onReply }: CanvasCommentsPanelProps) {
    if (comments.length === 0) return null;
    return (
        <div className="shrink-0 max-h-64 overflow-y-auto border-t border-[#e0e0e0] dark:border-[#474749]" data-testid="canvas-panel-comments">
            <div className="flex items-center gap-2 px-3 py-1.5 text-[10px] font-semibold text-[#848484]">
                <span className="flex-1">Comments ({comments.length})</span>
                {onSend && openComments.length > 0 && (
                    <button
                        type="button"
                        className="underline font-semibold disabled:opacity-40"
                        disabled={sending}
                        onClick={onSend}
                        data-testid="canvas-panel-send-comments"
                    >
                        {sending ? 'Sending…' : `Send ${openComments.length} to AI`}
                    </button>
                )}
            </div>
            <div className="flex flex-col gap-1.5 px-2 pb-2">
                {comments.map(comment => (
                    <div key={comment.id} data-testid={`canvas-comment-${comment.id}`}>
                        <CommentCard
                            comment={{ ...comment, author: 'You' }}
                            onClick={() => undefined}
                            onDelete={() => onDelete(comment.id)}
                            onEdit={text => onUpdate(comment.id, { comment: text })}
                            onResolve={() => onUpdate(comment.id, { status: 'resolved' })}
                            onUnresolve={() => onUpdate(comment.id, { status: 'open' })}
                            onReply={text => onReply(comment.id, text)}
                        />
                    </div>
                ))}
            </div>
        </div>
    );
}
