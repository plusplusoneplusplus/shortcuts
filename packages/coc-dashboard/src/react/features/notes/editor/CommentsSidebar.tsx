import { Spinner } from '../../../ui/Spinner';
import { CommentCard, type CardComment } from '../../../tasks/comments/CommentCard';
import { NOTE_REPLY_AUTHOR, type CommentThread } from '../noteCommentsApi';
import type { UseCommentsReturn, CommentFilter } from './useComments';
import './commentsPanel.css';
import { tr } from '../../../../i18n';

export interface CommentsSidebarProps {
    workspaceId: string;
    notePath: string | null;
    selectedThreadId: string | null;
    onThreadSelect: (threadId: string | null) => void;
    comments: UseCommentsReturn;
    /** Callback to trigger AI batch-resolve for all open comments. */
    onResolveWithAI?: () => Promise<void>;
}

/** A note thread on the shared comment card: the first message is the comment, the rest are replies. */
function threadToCard(thread: CommentThread): CardComment {
    const [first, ...rest] = thread.comments;
    return {
        id: thread.id,
        selectedText: thread.anchor.quotedText,
        comment: first?.content ?? '',
        status: thread.status,
        author: NOTE_REPLY_AUTHOR,
        createdAt: thread.createdAt,
        replies: rest.map(m => ({ id: m.id, author: NOTE_REPLY_AUTHOR, text: m.content, createdAt: m.createdAt })),
    };
}

const FILTER_TABS: Array<{ name: CommentFilter; label: string }> = [
    { name: 'all', label: tr('common.all') },
    { name: 'open', label: tr('common.open') },
    { name: 'resolved', label: tr('notes.resolved') },
];

function getCountForFilter(comments: UseCommentsReturn, name: CommentFilter): number {
    switch (name) {
        case 'all': return comments.totalCount;
        case 'open': return comments.openCount;
        case 'resolved': return comments.resolvedCount;
    }
}

export function CommentsSidebar({ comments, selectedThreadId, onThreadSelect, onResolveWithAI }: CommentsSidebarProps) {
    return (
        <div className="flex flex-col h-full" data-testid="comments-sidebar">
            <div
                data-testid="comments-header"
                className="flex items-center justify-between px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]"
            >
                <div className="flex items-center">
                    <span className="text-xs font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                        {tr('notes.comments2')}
                    </span>
                    <span
                        data-testid="comments-count-badge"
                        className="inline-flex ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] bg-[#5b4bdb]/10 text-[#5b4bdb]"
                    >
                        {comments.totalCount}
                    </span>
                </div>
                {onResolveWithAI && comments.openCount > 0 && (
                    <button
                        data-testid="resolve-with-ai-btn"
                        className="text-[10px] px-2 py-0.5 rounded-full bg-[#5b4bdb]/10 text-[#5b4bdb] hover:bg-[#5b4bdb]/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        disabled={comments.resolveWithAILoading}
                        onMouseDown={e => {
                            e.preventDefault();
                            onResolveWithAI();
                        }}
                    >
                        {comments.resolveWithAILoading ? tr('notes.resolving') : tr('notes.resolveAllWithAi')}
                    </button>
                )}
            </div>

            {/* Filter tabs */}
            <div
                data-testid="comments-filter"
                className="flex items-center gap-1 px-3 py-1.5 border-b border-[#e0e0e0] dark:border-[#3c3c3c]"
            >
                {FILTER_TABS.map(tab => (
                    <button
                        key={tab.name}
                        data-testid={`filter-${tab.name}`}
                        className={
                            comments.filter === tab.name
                                ? 'text-[10px] px-2 py-0.5 rounded-full transition-colors bg-[#5b4bdb] text-white'
                                : 'text-[10px] px-2 py-0.5 rounded-full transition-colors text-[#616161] dark:text-[#999] hover:bg-black/[0.04] dark:hover:bg-white/[0.04]'
                        }
                        onMouseDown={e => {
                            e.preventDefault();
                            comments.setFilter(tab.name);
                        }}
                    >
                        {tab.label} ({getCountForFilter(comments, tab.name)})
                    </button>
                ))}
            </div>

            {/* Content area */}
            {comments.loading && (
                <div className="flex items-center justify-center py-8" data-testid="comments-loading">
                    <Spinner size="sm" />
                    <span className="ml-2 text-xs text-[#848484] dark:text-[#666]">{tr('notes.loadingComments')}</span>
                </div>
            )}

            {comments.error && !comments.loading && (
                <div className="px-3 py-2" data-testid="comments-error">
                    <span className="text-xs text-red-500 dark:text-red-400">{comments.error}</span>
                    <button
                        className="ml-2 text-xs text-[#5b4bdb] underline"
                        onMouseDown={e => {
                            e.preventDefault();
                            comments.reload();
                        }}
                    >
                        {tr('common.retry')}
                    </button>
                </div>
            )}

            {!comments.loading && !comments.error && comments.threads.length === 0 && (
                <div
                    className="flex flex-col items-center justify-center py-8 gap-2 text-xs text-[#848484] dark:text-[#666] italic select-none"
                    data-testid="comments-empty"
                >
                    <span className="text-2xl">💬</span>
                    <span className="text-center">{tr('notes.noCommentsYetSelectTextAnd')}</span>
                </div>
            )}

            {!comments.loading && !comments.error && comments.threads.length > 0 && (
                <div
                    className="flex-1 overflow-y-auto py-1 px-2 flex flex-col gap-2"
                    data-testid="comments-thread-list"
                >
                    {comments.threads.map(thread => (
                        <CommentCard
                            key={thread.id}
                            comment={threadToCard(thread)}
                            selected={thread.id === selectedThreadId}
                            onClick={() => {
                                comments.selectThread(thread.id);
                                onThreadSelect(thread.id);
                            }}
                            onResolve={() => { void comments.resolveThread(thread.id); }}
                            onUnresolve={() => { void comments.reopenThread(thread.id); }}
                            onEdit={text => { void comments.editComment(thread.id, thread.id, text); }}
                            onDelete={() => { void comments.deleteThread(thread.id); }}
                            onReply={text => { void comments.addComment(thread.id, text); }}
                            onEditReply={(replyId, text) => { void comments.editComment(thread.id, replyId, text); }}
                            onDeleteReply={replyId => { void comments.deleteComment(thread.id, replyId); }}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}
