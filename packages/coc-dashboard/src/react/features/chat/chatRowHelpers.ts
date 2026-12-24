/**
 * chatRowHelpers — chat recency, row title and selection id helpers.
 *
 * Kept free of `ChatListPane` imports so the chat list and the rail share one
 * recency rule and one row-title rule without a module cycle.
 */

import { visiblePromptTextWithContext } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { isQueueProcessId, toQueueProcessId } from '../../utils/queue-process-id';
import { tr } from '../../../i18n';

/** Chats-tab recency: newest `completedAt || startedAt || createdAt` first. */
export function compareChatRecency(a: any, b: any): number {
    const timeA = a.completedAt || a.startedAt || a.createdAt || 0;
    const timeB = b.completedAt || b.startedAt || b.createdAt || 0;
    return new Date(timeB).getTime() - new Date(timeA).getTime();
}

/** Sidebar row title: custom title → AI title → latest message → prompt. */
export function getChatRowTitle(task: any): string {
    const promptText = visiblePromptTextWithContext(task.prompt || task.promptPreview || task.payload?.promptContent || task.payload?.prompt || '', task.payload?.attachmentContext);
    const promptFallback = promptText && !/^Use the \S+ skill\.$/.test(promptText)
        ? (promptText.length > 50 ? promptText.substring(0, 47) + '…' : promptText)
        : (task.type === 'chat' ? tr('common.chat') : (task.type || tr('chat.task')));
    return (task.customTitle as string | undefined)
        || (task.title as string | undefined)
        || (task.lastMessagePreview as string | undefined)
        || promptFallback;
}

/** The process id `selectTask` files a selection under. */
export function getChatSelectionId(task: any): string {
    const id = String(task.id);
    return isQueueProcessId(id) ? id : (task.processId ?? toQueueProcessId(id));
}
