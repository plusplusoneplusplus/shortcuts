/**
 * CommentPopover — portal-based floating popover that displays a comment's
 * content next to its highlighted text in the editor.
 */

import { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { cn, Button, Spinner } from '../../ui';
import { clampToViewport } from './InlineCommentPopup';
import { AICommandMenu } from './AICommandMenu';
import { MarkdownView } from '../../shared/MarkdownView';
import { renderMarkdown } from '../../../shared/markdown/renderMarkdown';
import type { AnyComment, AnyCommentCategory } from '../../../comments/shared-comment-types';
import { getAnyCommentCategory, getAnyCommentCategoryInfo } from '../../../comments/shared-comment-types';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { BottomSheet } from '../../ui/BottomSheet';
import { tr } from '../../../i18n';

const ACTION_BTN = 'inline-flex items-center justify-center w-6 h-6 rounded transition-colors text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]';

export interface CommentPopoverProps {
    comment: AnyComment;
    position: { top: number; left: number };
    onClose: () => void;
    onResolve: (id: string) => void;
    onUnresolve: (id: string) => void;
    onDelete: (id: string) => void;
    onEdit: (id: string, text: string) => void;
    onAskAI?: (id: string, commandId: string, customQuestion?: string) => void;
    aiLoading?: boolean;
    aiError?: string | null;
    onClearAiError?: (id: string) => void;
    onFixWithAI?: (id: string) => Promise<void>;
    isResolving?: boolean;
    isDeleting?: boolean;
}

export function CommentPopover({
    comment,
    position,
    onClose,
    onResolve,
    onUnresolve,
    onDelete,
    onEdit,
    onAskAI,
    aiLoading,
    aiError,
    onClearAiError,
    onFixWithAI,
    isResolving,
    isDeleting,
}: CommentPopoverProps) {
    const popoverRef = useRef<HTMLDivElement>(null);
    const [clampedPos, setClampedPos] = useState(position);
    const [editing, setEditing] = useState(false);
    const [editText, setEditText] = useState(comment.comment);
    const { isMobile } = useBreakpoint();

    const category: AnyCommentCategory = getAnyCommentCategory(comment);
    const info = getAnyCommentCategoryInfo(comment);
    const isResolved = comment.status === 'resolved';

    useEffect(() => {
        if (popoverRef.current) {
            const rect = popoverRef.current.getBoundingClientRect();
            setClampedPos(clampToViewport(position, rect.width, rect.height));
        }
    }, [position]);

    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [onClose]);


    const handleSave = () => {
        const trimmed = editText.trim();
        if (trimmed && trimmed !== comment.comment) {
            onEdit(comment.id, trimmed);
        }
        setEditing(false);
    };

    const popoverContent = (
        <>
            {/* Header: status dot + category + author + time + close */}
            <div className="flex items-center gap-1.5">
                <span className={cn('w-2 h-2 rounded-full shrink-0', isResolved ? 'bg-green-500' : 'bg-[#5b4bdb]')}
                    title={isResolved ? tr('tasks.resolved') : tr('common.open')} />
                <span className="text-[10px] text-[#848484]" title={info.label}>{info.icon}</span>
                <span className="text-[10px] text-[#848484] truncate">{comment.author || tr('tasks.anonymous')}</span>
                {comment.createdAt && (
                    <span className="text-[10px] text-[#a0a0a0] ml-auto shrink-0">
                        {new Date(comment.createdAt).toLocaleString()}
                    </span>
                )}
                {!isMobile && (
                    <button
                        className="shrink-0 w-5 h-5 inline-flex items-center justify-center rounded text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] text-sm leading-none"
                        onClick={onClose}
                        data-testid="popover-close"
                        aria-label={tr('common.close')}
                    >
                        &times;
                    </button>
                )}
            </div>

            {comment.selectedText && (
                <blockquote className="border-l-2 border-[#5b4bdb] dark:border-[#8577f5] pl-2 text-[11px] text-[#848484] italic line-clamp-2">
                    {comment.selectedText.length > 200
                        ? comment.selectedText.substring(0, 200) + '…'
                        : comment.selectedText}
                </blockquote>
            )}

            {/* Comment body or edit textarea */}
            {editing ? (
                <div className="flex flex-col gap-1">
                    <textarea
                        className="w-full p-1.5 text-xs rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] resize-y min-h-[60px]"
                        value={editText}
                        onChange={e => setEditText(e.target.value)}
                        rows={3}
                        data-testid="popover-edit-textarea"
                        autoFocus
                    />
                    <div className="flex gap-1 justify-end">
                        <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>{tr('common.cancel')}</Button>
                        <Button size="sm" onClick={handleSave}>{tr('common.save')}</Button>
                    </div>
                </div>
            ) : (
                <div className="text-xs text-[#1e1e1e] dark:text-[#cccccc]" data-testid="popover-comment-body">
                    {comment.comment}
                </div>
            )}

            {(comment.aiResponse || (aiLoading && !comment.aiResponse)) && (
                <div className="p-1.5 rounded bg-[#5b4bdb]/5 dark:bg-[#8577f5]/5 border-l-2 border-[#5b4bdb] dark:border-[#8577f5]" data-testid="popover-ai-response">
                    <div className="text-[10px] text-[#5b4bdb] dark:text-[#8577f5] font-medium mb-0.5">{tr('tasks.ai2')}</div>
                    {aiLoading && !comment.aiResponse ? (
                        <div data-testid="popover-ai-loading"><Spinner size="sm" /></div>
                    ) : (
                        <div className="max-h-[180px] overflow-y-auto text-[11px] text-[#1e1e1e] dark:text-[#cccccc]">
                            <MarkdownView html={renderMarkdown(comment.aiResponse!)} tableWrapToggle />
                        </div>
                    )}
                </div>
            )}

            {aiError && (
                <div
                    className="flex items-start gap-1.5 p-1.5 rounded bg-red-500/10 border border-red-500/20 text-[11px] text-red-600 dark:text-red-400"
                    data-testid="popover-ai-error"
                >
                    <span className="flex-1">{aiError}</span>
                    {onClearAiError && (
                        <button className="shrink-0 hover:opacity-70" onClick={() => onClearAiError(comment.id)} aria-label={tr('tasks.dismissError')}>×</button>
                    )}
                </div>
            )}

            {/* Compact icon-only action row */}
            {!editing && (
                <div className={cn('flex items-center gap-0.5 pt-1 border-t border-[#e0e0e0] dark:border-[#3c3c3c]', isMobile && 'flex-wrap gap-1')}>
                    {isResolved ? (
                        <button className={cn(ACTION_BTN, isMobile && 'touch-target')} onClick={() => onUnresolve(comment.id)} disabled={isResolving} title={tr('tasks.reopen')} aria-label={tr('tasks.reopen')}>🔓</button>
                    ) : (
                        <button className={cn(ACTION_BTN, isMobile && 'touch-target')} onClick={() => onResolve(comment.id)} disabled={isResolving} title={tr('tasks.resolve')} aria-label={tr('tasks.resolve')}>✅</button>
                    )}
                    <button className={cn(ACTION_BTN, isMobile && 'touch-target')} onClick={() => { setEditing(true); setEditText(comment.comment); }} title={tr('common.edit')} aria-label={tr('common.edit')}>✏️</button>
                    <button className={cn(ACTION_BTN, isMobile && 'touch-target')} onClick={() => { onDelete(comment.id); onClose(); }} disabled={isDeleting} title={tr('common.delete')} aria-label={tr('common.delete')}>🗑️</button>
                    {onAskAI && (
                        <AICommandMenu
                            onCommand={(cmdId, q) => onAskAI(comment.id, cmdId, q)}
                            loading={aiLoading}
                            triggerClassName={cn(ACTION_BTN, isMobile && 'touch-target')}
                            data-testid="popover-ai"
                        />
                    )}
                    {onFixWithAI && !isResolved && (
                        <button
                            className={cn(ACTION_BTN, isMobile && 'touch-target')}
                            onClick={() => onFixWithAI(comment.id)}
                            title={tr('tasks.fixWithAi')}
                            aria-label={tr('tasks.fixWithAi')}
                            data-testid="popover-fix-with-ai"
                        >
                            🔧
                        </button>
                    )}
                </div>
            )}
        </>
    );

    if (isMobile) {
        return (
            <BottomSheet isOpen={true} onClose={onClose}>
                <div className="p-4 flex flex-col gap-1.5" data-testid="comment-popover">
                    {popoverContent}
                </div>
            </BottomSheet>
        );
    }

    return ReactDOM.createPortal(
        <div
            ref={popoverRef}
            className="fixed z-[10003] min-w-[300px] rounded-lg bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] shadow-xl p-2.5 flex flex-col gap-1.5 overflow-hidden resize"
            style={{ top: clampedPos.top, left: clampedPos.left }}
            data-testid="comment-popover"
        >
            {popoverContent}
        </div>,
        document.body,
    );
}
