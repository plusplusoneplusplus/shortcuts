import { useRef } from 'react';
import type { ReactNode } from 'react';
import type { TocEntry } from '@plusplusoneplusplus/tiptap-kit/toc';
import { TocPanel } from '@plusplusoneplusplus/tiptap-react/toc';
import { tr } from '../../../../../i18n';

/** Right-end toolbar controls owned by the host rather than by the editor. */
export interface ToolbarHostActionsProps {
    commentsPanelOpen?: boolean;
    onToggleCommentsPanel?: () => void;
    commentCount?: number;
    aiEditCount?: number;
    onToggleAiEdits?: () => void;
    aiEditsVisible?: boolean;
    toolbarRight?: ReactNode;
    onRefresh?: () => void;
    refreshing?: boolean;
    chatPanelOpen?: boolean;
    onToggleChatPanel?: () => void;
    chatDisabledReason?: string;
    hasExistingChat?: boolean;
    tocOpen?: boolean;
    onToggleToc?: () => void;
    tocEntries?: TocEntry[];
    tocActiveIndex?: number | null;
    onTocJump?: (entry: TocEntry) => void;
}

/**
 * Whether any host action is present. The caller uses this to decide whether to emit the `ml-auto` spacer at all, so
 * a toolbar with no host actions does not grow an invisible right-hand group.
 */
export function hasHostActions(props: ToolbarHostActionsProps): boolean {
    return Boolean(
        props.onToggleCommentsPanel
        || props.toolbarRight
        || props.onRefresh
        || props.onToggleChatPanel
        || props.chatDisabledReason
        || props.onToggleToc
        || (props.aiEditCount ?? 0) > 0,
    );
}

export function ToolbarHostActions({
    commentsPanelOpen,
    onToggleCommentsPanel,
    commentCount,
    aiEditCount,
    onToggleAiEdits,
    aiEditsVisible,
    toolbarRight,
    onRefresh,
    refreshing,
    chatPanelOpen,
    onToggleChatPanel,
    chatDisabledReason,
    hasExistingChat,
    tocOpen,
    onToggleToc,
    tocEntries = [],
    tocActiveIndex = null,
    onTocJump,
}: ToolbarHostActionsProps) {
    const tocRef = useRef<HTMLDivElement>(null);
    const hasHeadings = tocEntries.length > 0;

    return (
        <>
            <div className="ml-auto" />
            {(aiEditCount ?? 0) > 0 && onToggleAiEdits && (
                <button
                    type="button"
                    className={
                        'text-xs px-2 py-0.5 rounded ' +
                        (aiEditsVisible
                            ? 'bg-[#e8f5e9] dark:bg-[#1b3a1b] text-green-700 dark:text-green-300'
                            : 'text-[#888] hover:text-[#333] dark:hover:text-white')
                    }
                    onClick={onToggleAiEdits}
                    title={aiEditsVisible ? tr('notes.hideAiChanges') : tr('notes.showAiChanges')}
                    data-testid="ai-edits-toggle"
                >
                    ✦ {aiEditCount}
                </button>
            )}
            {onToggleCommentsPanel && (
                <button
                    type="button"
                    className={
                        'text-xs px-2 py-0.5 rounded ' +
                        (commentsPanelOpen
                            ? 'bg-[#e8e8e8] dark:bg-[#3c3c3c] text-[#333] dark:text-white'
                            : 'text-[#888] hover:text-[#333] dark:hover:text-white')
                    }
                    onClick={onToggleCommentsPanel}
                    data-testid="comments-panel-toggle"
                    aria-label={commentsPanelOpen ? tr('notes.hideComments') : tr('notes.showComments')}
                >
                    💬{(commentCount ?? 0) > 0 && (
                        <span className="ml-1 text-[10px]" data-testid="comments-toggle-count">
                            {commentCount}
                        </span>
                    )}
                </button>
            )}
            {(onToggleChatPanel || chatDisabledReason) && (
                <button
                    type="button"
                    className={
                        'text-xs px-2 py-0.5 rounded ' +
                        (chatDisabledReason
                            ? 'text-[#8c959f] dark:text-[#555] cursor-not-allowed'
                            : chatPanelOpen
                            ? 'bg-[#e8e8e8] dark:bg-[#3c3c3c] text-[#333] dark:text-white'
                            : hasExistingChat
                                ? 'text-[#5b4bdb] dark:text-[#8577f5] hover:bg-[#e0eef9] dark:hover:bg-[#2b2752]'
                                : 'text-[#888] hover:text-[#333] dark:hover:text-white')
                    }
                    onClick={onToggleChatPanel}
                    disabled={Boolean(chatDisabledReason)}
                    data-testid="chat-panel-toggle"
                    aria-label={chatDisabledReason ?? (chatPanelOpen ? tr('notes.hideAiChat') : hasExistingChat ? tr('notes.continueAiChat') : tr('notes.showAiChat'))}
                    title={chatDisabledReason ?? (chatPanelOpen ? tr('notes.hideAiChat') : hasExistingChat ? tr('notes.continueAiChat') : tr('notes.showAiChat'))}
                >
                    🤖
                </button>
            )}
            {onToggleToc && (
                <div className="relative" ref={tocRef}>
                    <button
                        type="button"
                        title={hasHeadings ? tr('notes.tableOfContents') : tr('notes.noHeadingsInThisNote')}
                        aria-label={tr('notes.tableOfContents')}
                        disabled={!hasHeadings}
                        className={
                            'text-xs px-2 py-0.5 rounded ' +
                            (tocOpen && hasHeadings
                                ? 'bg-[#e8e8e8] dark:bg-[#3c3c3c] text-[#333] dark:text-white'
                                : !hasHeadings
                                    ? 'opacity-40 cursor-not-allowed text-[#888]'
                                    : 'text-[#888] hover:text-[#333] dark:hover:text-white')
                        }
                        onClick={onToggleToc}
                        data-testid="toc-toggle-btn"
                    >
                        ≡
                    </button>
                    {tocOpen && hasHeadings && onTocJump && (
                        <TocPanel
                            entries={tocEntries}
                            activeIndex={tocActiveIndex}
                            onJump={onTocJump}
                            onClose={onToggleToc}
                        />
                    )}
                </div>
            )}
            {onRefresh && (
                <button
                    type="button"
                    className="text-xs px-2 py-0.5 rounded text-[#888] hover:text-[#333] dark:hover:text-white disabled:opacity-40 disabled:cursor-not-allowed"
                    onClick={onRefresh}
                    disabled={refreshing}
                    aria-label={tr('common.refresh')}
                    title={tr('notes.refreshCtrlShiftR')}
                    data-testid="note-editor-refresh-btn"
                >
                    ↻
                </button>
            )}
            {toolbarRight}
        </>
    );
}
