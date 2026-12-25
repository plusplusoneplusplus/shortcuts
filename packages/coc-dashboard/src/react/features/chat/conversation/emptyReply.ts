/** Replies that were stored with only the "(No text response)" placeholder. */

import type { ClientConversationTurn } from '../../../types/dashboard';
import { THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../../../i18n';

const STORED_PLACEHOLDER = '(No text response)';

function hasToolCalls(turn: ClientConversationTurn): boolean {
    return (turn.toolCalls?.length ?? 0) > 0 || (turn.timeline ?? []).some(item => !!item?.toolCall);
}

function isPlaceholderOnly(turn: ClientConversationTurn): boolean {
    if (turn.role !== 'assistant' || turn.streaming || turn.isError || turn.interrupted) return false;
    const text = (turn.content ?? '').trim();
    return (text === STORED_PLACEHOLDER || text === tr('chat.noTextResponse')) && !hasToolCalls(turn);
}

/** A thread's result or pull request news, which the orchestrator may leave without an answer on purpose. */
function isThreadReport(turn: ClientConversationTurn): boolean {
    if (turn.turnSource) return turn.turnSource.source === 'chat' && turn.turnSource.role === 'thread';
    return !!turn.content?.includes(THREAD_RESULT_PREFIX);
}

/**
 * How `turns[index]` shows when the agent wrote nothing: `hide` for an answer to a thread's result or pull request
 * news, `note` for an answer to any other message (a person, wake-up, schedule, trigger, orchestrator), as that may
 * be a failed run; `show` for any other turn.
 */
export function emptyReplyDisplay(turns: readonly ClientConversationTurn[], index: number): 'show' | 'hide' | 'note' {
    if (!isPlaceholderOnly(turns[index])) return 'show';
    for (let i = index - 1; i >= 0; i--) {
        if (turns[i].role === 'user') return isThreadReport(turns[i]) ? 'hide' : 'note';
    }
    return 'show';
}
