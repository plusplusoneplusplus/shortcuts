/**
 * ChatDetailPane — right-side detail switcher for the Activity tab.
 *
 * Routes purely on the selected task id, so a deep link works before the queue list has loaded — ChatDetail fetches
 * the task itself. With no id, renders NewChatArea (or an empty-state prompt when read-only). A task that is popped
 * out into its own window, or floated as an overlay, gets a placeholder with a "Restore inline" button instead of a
 * second copy of the chat.
 */

import { ChatDetail } from './ChatDetail';
import { NewChatArea } from './NewChatArea';
import { usePopOut } from '../../contexts/PopOutContext';
import { useFloatingChats } from '../../contexts/FloatingChatsContext';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { tr } from '../../../i18n';

export interface ChatDetailPaneProps {
    selectedTaskId: string | null;
    selectedTask: any | null;
    onBack?: () => void;
    workspaceId?: string;
    /** Clone-qualified identity for Ralph launches opened from this workspace. */
    sourceSelectionId?: string;
    /** When true, hides the follow-up input area (read-only view). */
    readOnly?: boolean;
    /** When true, hides the ask/autopilot mode selector in the follow-up input. */
    hideModeSelector?: boolean;
    /**
     * Active chat-list search query — forwarded to ChatDetail so the open conversation highlights matches while the
     * search box is open.
     */
    searchHighlightQuery?: string;
    targetTurnIndex?: number;
    /** Forwarded to ChatDetail: the selected chat does not exist. */
    onNotFound?: (taskId: string) => void;
    onStartNewChat?: () => void;
    /** Forwarded to ChatDetail: leave the chat after the header's Delete removed it. */
    onChatDeleted?: (taskId: string) => void;
}

export function ChatDetailPane({ selectedTaskId, onBack, workspaceId, sourceSelectionId, readOnly, hideModeSelector, searchHighlightQuery, targetTurnIndex, onNotFound, onStartNewChat, onChatDeleted }: ChatDetailPaneProps) {
    const { poppedOutTasks, markRestored } = usePopOut();
    const { floatingChats, unfloatChat } = useFloatingChats();
    const owner = useWorkspaceOwner(workspaceId);
    const stateKey = owner ? `${owner.selectionId}|${selectedTaskId}` : selectedTaskId;

    if (!selectedTaskId) {
        if (readOnly) {
            return (
                <div className="flex items-center justify-center h-full text-sm text-ink-faint" data-testid="activity-tasks-empty">
                    <div className="text-center space-y-2">
                        <div className="text-2xl opacity-40">☑</div>
                        <div>{tr('chat.selectATaskToViewIts')}</div>
                    </div>
                </div>
            );
        }
        return <NewChatArea workspaceId={workspaceId} sourceSelectionId={sourceSelectionId} onBack={onBack} />;
    }

    if (poppedOutTasks.has(stateKey!)) {
        return (
            <div className="flex items-center justify-center h-full text-sm text-ink-faint" data-testid="activity-popped-out-placeholder">
                <div className="text-center space-y-3">
                    <div className="text-2xl">↗</div>
                    <div>{tr('chat.chatIsOpenInASeparate')}</div>
                    <button
                        className="text-sm text-accent hover:text-accent-strong dark:text-accent-dark dark:hover:text-[#a69cf8] underline"
                        onClick={() => markRestored(stateKey!)}
                        data-testid="activity-chat-restore-btn"
                    >
                        {tr('chat.restoreInline')}
                    </button>
                </div>
            </div>
        );
    }

    if (floatingChats.has(stateKey!)) {
        return (
            <div className="flex items-center justify-center h-full text-sm text-ink-faint" data-testid="activity-floating-placeholder">
                <div className="text-center space-y-3">
                    <div className="text-2xl">💬</div>
                    <div>{tr('chat.chatIsFloating')}</div>
                    <button
                        className="text-sm text-accent hover:text-accent-strong dark:text-accent-dark dark:hover:text-[#a69cf8] underline"
                        onClick={() => unfloatChat(stateKey!)}
                        data-testid="activity-chat-restore-inline-btn"
                    >
                        {tr('chat.restoreInline')}
                    </button>
                </div>
            </div>
        );
    }

    return <ChatDetail key={selectedTaskId} taskId={selectedTaskId} onBack={onBack} workspaceId={workspaceId} sourceSelectionId={sourceSelectionId} readOnly={readOnly} hideModeSelector={hideModeSelector} searchHighlightQuery={searchHighlightQuery} targetTurnIndex={targetTurnIndex} onNotFound={onNotFound} unavailableAction={onStartNewChat ? { kind: 'new', onClick: onStartNewChat } : undefined} onChatDeleted={onChatDeleted} />;
}
