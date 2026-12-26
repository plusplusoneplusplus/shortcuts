/** CommentReply — a single reply row inside a CommentCard, with optional edit and delete actions. */

import { useRef, useState } from 'react';
import type { AnyCommentReply } from '../../../comments/shared-comment-types';
import { formatRelativeTime } from '../../utils/format';
import { tr } from '../../../i18n';

interface CommentReplyProps {
    reply: AnyCommentReply;
    onEdit?: (text: string) => void;
    onDelete?: () => void;
}

const REPLY_ACTION = 'text-[10px] text-ink-faint hover:text-ink dark:hover:text-ink-dark';

export function CommentReply({ reply, onEdit, onDelete }: CommentReplyProps) {
    const [editing, setEditing] = useState(false);
    const [text, setText] = useState(reply.text);
    // Escape unmounts the input, which can fire blur; this stops that blur from saving.
    const cancelled = useRef(false);

    const save = () => {
        if (cancelled.current) return;
        const trimmed = text.trim();
        if (trimmed && trimmed !== reply.text) onEdit?.(trimmed);
        setEditing(false);
    };

    return (
        <div
            className={`group/reply flex flex-col gap-0.5 px-2 py-1.5 text-xs border-l-2 ${
                reply.isAI
                    ? 'border-accent bg-accent/5 dark:border-accent-dark dark:bg-accent-dark/5'
                    : 'border-line dark:border-line-dark'
            }`}
            data-testid={`comment-reply-${reply.id}`}
            onClick={e => { if (onEdit || onDelete) e.stopPropagation(); }}
        >
            <div className="flex items-center gap-2 text-[10px] text-ink-faint">
                <span className="font-medium">{reply.isAI ? tr('tasks.ai2') : reply.author}</span>
                <span>{formatRelativeTime(reply.createdAt)}</span>
                {!editing && (onEdit || onDelete) && (
                    <span className="ml-auto flex gap-1 opacity-0 group-hover/reply:opacity-100 focus-within:opacity-100">
                        {onEdit && (
                            <button className={REPLY_ACTION} onClick={() => { cancelled.current = false; setText(reply.text); setEditing(true); }}
                                title={tr('tasks.editReply')} aria-label={tr('tasks.editReply')} data-testid={`edit-reply-${reply.id}`}>✏️</button>
                        )}
                        {onDelete && (
                            <button className={REPLY_ACTION} onClick={onDelete}
                                title={tr('tasks.deleteReply')} aria-label={tr('tasks.deleteReply')} data-testid={`delete-reply-${reply.id}`}>🗑️</button>
                        )}
                    </span>
                )}
            </div>
            {editing ? (
                <input
                    type="text"
                    value={text}
                    onChange={e => setText(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter') save();
                        if (e.key === 'Escape') { cancelled.current = true; setEditing(false); }
                    }}
                    onBlur={save}
                    aria-label={tr('tasks.editReply')}
                    data-testid={`edit-reply-input-${reply.id}`}
                    className="w-full text-xs px-2 py-1 rounded border border-line dark:border-line-dark bg-white dark:bg-panel-dark text-ink dark:text-ink-dark"
                    autoFocus
                />
            ) : (
                <div className="text-ink dark:text-ink-dark">{reply.text}</div>
            )}
        </div>
    );
}
