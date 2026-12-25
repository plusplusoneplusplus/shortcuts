/** Replies that were stored with only the "(No text response)" placeholder. */

import type { ClientConversationTurn } from '../../../types/dashboard';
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

/**
 * How `turns[index]` shows when the agent had nothing to add: `hide` for an answer to an automated message (thread
 * result, wake-up, schedule), `note` for an answer to a person's own message, `show` for any other turn.
 */
export function emptyReplyDisplay(turns: readonly ClientConversationTurn[], index: number): 'show' | 'hide' | 'note' {
    if (!isPlaceholderOnly(turns[index])) return 'show';
    for (let i = index - 1; i >= 0; i--) {
        if (turns[i].role === 'user') return turns[i].turnSource ? 'hide' : 'note';
    }
    return 'show';
}
