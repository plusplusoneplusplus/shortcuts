/**
 * CommentCard — the one comment card for every comment kind (task, diff, note, artifact): quote, body, AI response,
 * replies, reply box and actions.
 *
 * Action buttons use a compact icon-only style (similar to Word/Google Docs) with tooltip titles for discoverability.
 * Optional handlers hide their actions, so a surface shows only what its kind supports.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { cn, Button } from '../../ui';
import { CommentReply } from './CommentReply';
import { MarkdownView } from '../../shared/MarkdownView';
import { renderMarkdown } from '../../../shared/markdown/renderMarkdown';
import { AICommandMenu } from './AICommandMenu';
import type { AnyCommentReply } from '../../../comments/shared-comment-types';
import { formatRelativeTime, copyText } from '../../utils/format';
import { tr } from '../../../i18n';

const ACTION_BTN = 'inline-flex items-center justify-center w-6 h-6 rounded transition-colors text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-black/[0.06] dark:hover:bg-white/[0.08]';

/** The fields the card shows; every comment kind's record has them. */
export interface CardComment {
    id: string;
    selectedText?: string;
    comment: string;
    /** `open`, `resolved`, or a kind's own state (diff `orphaned`, artifact `sent`: delivered to the chat, waiting for the AI). */
    status: string;
    author?: string;
    createdAt: string;
    aiResponse?: string;
    replies?: AnyCommentReply[];
    /** Diff comments: the file the comment is on (shown with `showFilePath`). */
    context?: { filePath: string };
}

export interface CommentCardProps {
    comment: CardComment;
    onResolve?: () => void;
    onUnresolve?: () => void;
    onEdit?: (text: string) => void;
    onDelete: () => void;
    onAskAI?: (commandId: string, customQuestion?: string) => void;
    onClick: () => void;
    /** Replaces the status dot and author, on a surface where the author is always the user. */
    badge?: ReactNode;
    /** Highlights the card (e.g. the comment selected in the document). */
    selected?: boolean;
    /** Adds a reply box. */
    onReply?: (text: string) => void;
    onEditReply?: (replyId: string, text: string) => void;
    onDeleteReply?: (replyId: string) => void;
    aiLoading?: boolean;
    aiError?: string | null;
    onClearAiError?: () => void;
    onFixWithAI?: () => void;
    isResolving?: boolean;
    isDeleting?: boolean;
    showFilePath?: boolean;
    /** Builds this comment's resolve prompt; when set, the card offers Copy resolve prompt. */
    getResolvePrompt?: () => string;
    /** Drafts the resolve prompt into the current chat's composer. */
    onSendResolvePrompt?: (prompt: string) => void;
}

export function CommentCard({
    comment,
    onResolve,
    onUnresolve,
    onEdit,
    onDelete,
    onAskAI,
    onClick,
    aiLoading,
    aiError,
    onClearAiError,
    onFixWithAI,
    isResolving,
    isDeleting,
    showFilePath = false,
    getResolvePrompt,
    onSendResolvePrompt,
    selected,
    badge,
    onReply,
    onEditReply,
    onDeleteReply,
}: CommentCardProps) {
    const [replyText, setReplyText] = useState('');
    const [editing, setEditing] = useState(false);
    const [editText, setEditText] = useState(comment.comment);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [showAllReplies, setShowAllReplies] = useState(false);
    const [aiExpanded, setAiExpanded] = useState(false);
    const [promptFeedback, setPromptFeedback] = useState<string | null>(null);

    useEffect(() => {
        if (!promptFeedback) return;
        const timer = setTimeout(() => setPromptFeedback(null), 2000);
        return () => clearTimeout(timer);
    }, [promptFeedback]);

    const handleCopyPrompt = async () => {
        if (!getResolvePrompt) return;
        const ok = await copyText(getResolvePrompt(), { quiet: true });
        setPromptFeedback(tr(ok ? 'tasks.promptCopied' : 'tasks.copyFailed'));
    };

    const isResolved = comment.status === 'resolved';
    const replies = comment.replies || [];
    const visibleReplies = showAllReplies || replies.length <= 2 ? replies : replies.slice(-2);

    const handleSave = () => {
        const trimmed = editText.trim();
        if (trimmed && trimmed !== comment.comment) {
            onEdit?.(trimmed);
        }
        setEditing(false);
    };

    return (
        <div
            className={cn(
                'group/card flex flex-col gap-1.5 p-2.5 rounded-md border border-line bg-white dark:bg-page-dark text-xs cursor-pointer transition-colors',
                'hover:border-accent/40 dark:hover:border-accent-dark/40',
                selected ? 'dark:border-accent-dark ring-1 ring-accent/40 dark:ring-accent-dark/40' : 'dark:border-line-dark',
                isResolved && 'opacity-70',
            )}
            onClick={onClick}
            data-testid={`comment-card-${comment.id}`}
            role="article"
            aria-label={tr('tasks.commentByAuthor', { author: comment.author || tr('tasks.anonymous') })}
        >
            {/* Header: status dot + author + time + actions */}
            <div className="flex items-center gap-1.5">
                {badge ?? <>
                    <span className={cn('w-2 h-2 rounded-full shrink-0', isResolved ? 'bg-green-500' : comment.status === 'sent' ? 'bg-amber-500' : 'bg-accent')}
                        title={isResolved ? tr('tasks.resolved') : comment.status === 'sent' ? tr('tasks.sentToChat') : tr('common.open')}
                        data-testid="comment-status-dot" />
                    <span className="text-[10px] text-ink-faint truncate">{comment.author || tr('tasks.anonymous')}</span>
                </>}
                <span className="text-[10px] text-[#a0a0a0] ml-auto shrink-0">{formatRelativeTime(comment.createdAt)}</span>
            </div>
            {showFilePath && comment.context && (
                <span className="text-[10px] font-mono text-ink-faint truncate" title={comment.context.filePath}>
                    {comment.context.filePath.split('/').pop()}
                </span>
            )}

            {comment.selectedText && (
                <blockquote className="border-l-2 border-accent dark:border-accent-dark pl-2 text-[11px] text-ink-faint italic truncate max-w-full">
                    {comment.selectedText.length > 120
                        ? comment.selectedText.substring(0, 120) + '…'
                        : comment.selectedText}
                </blockquote>
            )}

            {/* Comment body */}
            {editing ? (
                <div className="flex flex-col gap-1" onClick={e => e.stopPropagation()}>
                    <textarea
                        className="w-full p-1.5 text-xs rounded border border-line dark:border-line-dark bg-white dark:bg-panel-dark text-ink dark:text-ink-dark resize-y min-h-[60px]"
                        value={editText}
                        onChange={e => setEditText(e.target.value)}
                        rows={3}
                        data-testid="comment-edit-textarea"
                    />
                    <div className="flex gap-1 justify-end">
                        <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>{tr('common.cancel')}</Button>
                        <Button size="sm" onClick={handleSave}>{tr('common.save')}</Button>
                    </div>
                </div>
            ) : (
                <div className="text-ink dark:text-ink-dark line-clamp-3">{comment.comment}</div>
            )}

            {comment.aiResponse && (
                <div
                    className="p-1.5 rounded bg-accent/5 dark:bg-accent-dark/5 border-l-2 border-accent dark:border-accent-dark"
                    data-testid="ai-response"
                    onClick={e => e.stopPropagation()}
                >
                    <div className="flex items-center justify-between mb-0.5">
                        <span className="text-[10px] text-accent dark:text-accent-dark font-medium">{tr('tasks.ai2')}</span>
                        <div className="flex gap-1">
                            <button
                                className="text-[10px] text-ink-faint hover:text-ink dark:hover:text-ink-dark"
                                onClick={() => copyText(comment.aiResponse!)}
                                title={tr('tasks.copyResponse')}
                                aria-label={tr('tasks.copyAiResponse')}
                                data-testid="ai-response-copy"
                            >⧉</button>
                            <button
                                className="text-[10px] text-ink-faint hover:text-ink dark:hover:text-ink-dark"
                                onClick={() => setAiExpanded(prev => !prev)}
                                title={aiExpanded ? tr('common.collapse') : tr('common.expand')}
                                aria-label={aiExpanded ? tr('tasks.collapseAiResponse') : tr('tasks.expandAiResponse')}
                                data-testid="ai-response-expand"
                            >{aiExpanded ? '▲' : '▼'}</button>
                        </div>
                    </div>
                    <div className={cn(!aiExpanded && 'line-clamp-3')}>
                        <MarkdownView html={renderMarkdown(comment.aiResponse)} tableWrapToggle />
                    </div>
                </div>
            )}

            {replies.length > 0 && (
                <div className="flex flex-col gap-1">
                    {replies.length > 2 && !showAllReplies && (
                        <button
                            className="text-[10px] text-accent dark:text-accent-dark text-left hover:underline"
                            onClick={e => { e.stopPropagation(); setShowAllReplies(true); }}
                            data-testid="show-all-replies"
                        >
                            {tr('tasks.showAllCountReplies', { count: replies.length })}
                        </button>
                    )}
                    {visibleReplies.map(r => (
                        <CommentReply
                            key={r.id}
                            reply={r}
                            onEdit={onEditReply ? text => onEditReply(r.id, text) : undefined}
                            onDelete={onDeleteReply ? () => onDeleteReply(r.id) : undefined}
                        />
                    ))}
                </div>
            )}

            {onReply && (
                <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
                    <input
                        type="text"
                        value={replyText}
                        onChange={e => setReplyText(e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter' && replyText.trim()) {
                                e.preventDefault();
                                onReply(replyText.trim());
                                setReplyText('');
                            }
                        }}
                        placeholder={tr('tasks.reply')}
                        aria-label={tr('tasks.reply2')}
                        data-testid={`comment-reply-input-${comment.id}`}
                        className="min-w-0 flex-1 text-xs px-2 py-1 rounded border border-line dark:border-line-dark bg-white dark:bg-panel-dark text-ink dark:text-ink-dark"
                    />
                </div>
            )}

            {/* Compact icon-only action row */}
            <div className="flex items-center gap-0.5 pt-1 border-t border-line dark:border-line-dark" onClick={e => e.stopPropagation()}>
                {!isResolved && onFixWithAI && (
                    <button
                        className={ACTION_BTN}
                        onClick={onFixWithAI}
                        title={tr('tasks.fixWithAi')}
                        aria-label={tr('tasks.fixWithAi')}
                        data-testid="fix-with-ai"
                    >
                        🔧
                    </button>
                )}
                {onAskAI && (
                    <AICommandMenu
                        onCommand={(cmdId, q) => q !== undefined ? onAskAI(cmdId, q) : onAskAI(cmdId)}
                        loading={aiLoading}
                        triggerClassName={ACTION_BTN}
                    />
                )}
                {isResolved ? (
                    onUnresolve && <button className={ACTION_BTN} onClick={onUnresolve} disabled={isResolving} title={tr('tasks.reopen')} aria-label={tr('tasks.reopen')}>🔓</button>
                ) : (
                    onResolve && <button className={ACTION_BTN} onClick={onResolve} disabled={isResolving} title={tr('tasks.resolve')} aria-label={tr('tasks.resolve')}>✅</button>
                )}
                {onEdit && (
                    <button className={ACTION_BTN} onClick={() => { setEditing(true); setEditText(comment.comment); }} title={tr('common.edit')} aria-label={tr('common.edit')}>✏️</button>
                )}
                {confirmDelete ? (
                    <>
                        <Button size="sm" variant="danger" onClick={onDelete} disabled={isDeleting} className="!px-1.5 !py-0.5 !text-[10px]">{tr('tasks.confirm')}</Button>
                        <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(false)} className="!px-1.5 !py-0.5 !text-[10px]">{tr('common.cancel')}</Button>
                    </>
                ) : (
                    <button className={ACTION_BTN} onClick={() => setConfirmDelete(true)} disabled={isDeleting} title={tr('common.delete')} aria-label={tr('common.delete')}>🗑️</button>
                )}
                {getResolvePrompt && (
                    <button
                        className={ACTION_BTN}
                        onClick={() => { void handleCopyPrompt(); }}
                        title={tr('tasks.copyResolvePrompt')}
                        aria-label={tr('tasks.copyResolvePrompt')}
                        data-testid="comment-copy-prompt"
                    >
                        📋
                    </button>
                )}
                {getResolvePrompt && (
                    <button
                        className={`${ACTION_BTN} disabled:opacity-40 disabled:cursor-not-allowed`}
                        onClick={() => onSendResolvePrompt?.(getResolvePrompt())}
                        disabled={!onSendResolvePrompt}
                        title={onSendResolvePrompt ? tr('tasks.sendToCurrentChat') : tr('tasks.sendToCurrentChatNoChat')}
                        aria-label={tr('tasks.sendToCurrentChat')}
                        data-testid="comment-send-prompt"
                    >
                        💬
                    </button>
                )}
                {promptFeedback && (
                    <span className="ml-1 text-[10px] text-ink-faint" role="status" data-testid="comment-prompt-feedback">
                        {promptFeedback}
                    </span>
                )}
            </div>

            {/* AI error banner */}
            {aiError && (
                <div
                    className="flex items-start gap-1.5 p-1.5 rounded bg-red-500/10 border border-red-500/20 text-[11px] text-red-600 dark:text-red-400"
                    data-testid="ai-error-banner"
                    onClick={e => e.stopPropagation()}
                >
                    <span className="flex-1">{aiError}</span>
                    {onClearAiError && (
                        <button className="shrink-0 hover:opacity-70" onClick={onClearAiError} aria-label={tr('tasks.dismissError')}>×</button>
                    )}
                </div>
            )}
        </div>
    );
}
