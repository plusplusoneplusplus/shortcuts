/**
 * Token streaming for Claude replies.
 *
 * With `includePartialMessages` on, the Agent SDK sends raw Messages API
 * stream events (`stream_event` frames) while the model writes, and then the
 * finished assistant message for each content block. This tracker turns the
 * text deltas into chunks for `onStreamingChunk` as they arrive, and tells the
 * caller which text of the finished message was already streamed, so nothing
 * is sent twice.
 *
 * Only main-agent frames should be fed in: subagent text keeps the
 * finished-message path.
 */

import { separateTextBlock } from './text-blocks';

/** The slice of a Messages API stream event the tracker reads. */
export interface ClaudeStreamEvent {
    type?: string;
    index?: number;
    message?: { id?: string };
    delta?: { type?: string; text?: string };
}

interface StreamedMessageText {
    /** Every text delta of the message, joined, without separators. */
    raw: string;
    /** How much of `raw` the finished message has already accounted for. */
    consumed: number;
}

export class ClaudePartialTextStream {
    private currentMessageId: string | undefined;
    private readonly startedBlocks = new Set<number>();
    private readonly streamed = new Map<string, StreamedMessageText>();

    /**
     * Read one stream event. Returns the text to emit now (with a paragraph
     * separator before the first delta of a text block, the same rule the
     * finished-message path applies), or `undefined` when there is none.
     */
    onStreamEvent(event: ClaudeStreamEvent | undefined, previousChunk: string | undefined): string | undefined {
        if (!event || typeof event !== 'object') return undefined;
        if (event.type === 'message_start') {
            this.currentMessageId = event.message?.id;
            this.startedBlocks.clear();
            return undefined;
        }
        if (event.type !== 'content_block_delta') return undefined;
        if (event.delta?.type !== 'text_delta') return undefined;
        const text = event.delta.text;
        if (!text || !this.currentMessageId) return undefined;
        const entry = this.streamed.get(this.currentMessageId) ?? { raw: '', consumed: 0 };
        entry.raw += text;
        this.streamed.set(this.currentMessageId, entry);
        const index = typeof event.index === 'number' ? event.index : -1;
        if (this.startedBlocks.has(index)) return text;
        this.startedBlocks.add(index);
        return separateTextBlock(previousChunk, text);
    }

    /**
     * Account for one text block of a finished assistant message.
     *
     * - `{ streamed: true, rest: '' }`: the block was fully streamed already.
     * - `{ streamed: true, rest }`: part was streamed; emit only `rest`.
     * - `{ streamed: false }`: nothing of it was streamed; emit it as before.
     */
    consumeFinishedText(messageId: string | undefined, text: string): { streamed: true; rest: string } | { streamed: false } {
        const entry = messageId ? this.streamed.get(messageId) : undefined;
        if (!entry) return { streamed: false };
        const remaining = entry.raw.slice(entry.consumed);
        if (remaining.startsWith(text)) {
            entry.consumed += text.length;
            return { streamed: true, rest: '' };
        }
        if (remaining.length > 0 && text.startsWith(remaining)) {
            entry.consumed = entry.raw.length;
            return { streamed: true, rest: text.slice(remaining.length) };
        }
        return { streamed: false };
    }
}
