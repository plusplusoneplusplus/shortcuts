/**
 * Emoji reactions the AI added with the `react` tool. A reaction belongs to
 * the user turn the reply answers; the last successful call wins.
 */

import type { ClientConversationTurn, ClientToolCall } from '../../../types/dashboard';
import { bareCocToolName } from '../../../utils/conversationScan';

export function isReactToolName(name: string | undefined): boolean {
    return bareCocToolName(name ?? '') === 'react';
}

function reactEmoji(call: ClientToolCall | undefined): string | undefined {
    if (!call || !isReactToolName(call.toolName) || call.status !== 'completed') return undefined;
    const args = typeof call.args === 'string' ? safeParse(call.args) : call.args;
    const emoji = typeof args?.emoji === 'string' ? args.emoji.trim() : '';
    return emoji || undefined;
}

function safeParse(value: string): any {
    try { return JSON.parse(value); } catch { return undefined; }
}

/** The reaction on `turns[index]`, read from the assistant turns that answer it. */
export function getUserTurnReaction(turns: readonly ClientConversationTurn[], index: number): string | undefined {
    if (turns[index]?.role !== 'user') return undefined;
    let reaction: string | undefined;
    for (let i = index + 1; i < turns.length && turns[i].role === 'assistant'; i++) {
        const turn = turns[i];
        const timelineCalls = (turn.timeline ?? []).map(item => item?.toolCall);
        const calls = timelineCalls.some(Boolean) ? timelineCalls : (turn.toolCalls ?? []);
        // Timeline items repeat a call as it progresses; any completed entry counts.
        for (const call of calls) reaction = reactEmoji(call) ?? reaction;
    }
    return reaction;
}
