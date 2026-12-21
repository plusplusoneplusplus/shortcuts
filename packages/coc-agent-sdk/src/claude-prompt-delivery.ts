/**
 * Tells whether the Claude CLI took a turn's prompt.
 *
 * Each prompt CoC streams carries a client `uuid`. The CLI reports the
 * command's lifecycle (`command_lifecycle`, `command_uuid`) and stamps the
 * frames of the turn that answers it (`user_message_uuid(s)`). A turn whose
 * stream ends without either never ran the prompt: a resumed session that
 * exits, or an old `result`, must not count as a finished reply.
 *
 * A CLI that stamps nothing (older builds) is judged by reply content
 * instead: text, a tool call, or a non-empty `result`.
 */

type Frame = Record<string, unknown>;

const STARTED_STATES = new Set(['started', 'completed']);

export class ClaudePromptDelivery {
    private taken = false;
    /** The CLI stamps frames, so unstamped content is not proof. */
    private stamping = false;

    constructor(readonly uuid: string) {}

    get accepted(): boolean {
        return this.taken;
    }

    /** The CLI stamped a frame with this prompt's uuid as taken (not just reply content seen). */
    get stamped(): boolean {
        return this.taken && this.stamping;
    }

    onFrame(value: unknown): void {
        if (this.taken || typeof value !== 'object' || value === null) return;
        const frame = value as Frame;
        if (frame.type === 'command_lifecycle') {
            this.stamping = true;
            if (frame.command_uuid === this.uuid && STARTED_STATES.has(String(frame.state))) this.taken = true;
            return;
        }
        const single = frame.user_message_uuid;
        const list = frame.user_message_uuids;
        if (typeof single === 'string' || Array.isArray(list)) {
            this.stamping = true;
            if (single === this.uuid || (Array.isArray(list) && list.includes(this.uuid))) this.taken = true;
            return;
        }
        if (!this.stamping && isReplyContent(frame)) this.taken = true;
    }
}

function isReplyContent(frame: Frame): boolean {
    if (frame.parent_tool_use_id) return false;
    if (frame.type === 'assistant') {
        const message = frame.message as { model?: unknown; content?: unknown } | undefined;
        if (message?.model === '<synthetic>') return false;
        return Array.isArray(message?.content) && message.content.length > 0;
    }
    if (frame.type === 'stream_event') {
        const event = frame.event as { type?: unknown } | undefined;
        return event?.type === 'content_block_start' || event?.type === 'content_block_delta';
    }
    if (frame.type === 'result') {
        return typeof frame.result === 'string' && frame.result.length > 0;
    }
    return false;
}
