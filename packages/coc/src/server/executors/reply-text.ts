import type { ToolCall } from '@plusplusoneplusplus/forge';

type ReplyToolCall = Pick<ToolCall, 'name' | 'status' | 'result' | 'args' | 'error' | 'parentToolCallId'>;

/** The summary of the turn's last finished top-level `task_complete` call, or ''. */
export function getTaskCompleteSummary(toolCalls: readonly ReplyToolCall[] | undefined): string {
    for (const call of [...(toolCalls ?? [])].reverse()) {
        if (call.name !== 'task_complete' || call.parentToolCallId) continue;
        if (call.error || call.status !== 'completed') return '';
        const fromResult = typeof call.result === 'string' ? call.result.trim() : '';
        if (fromResult) return fromResult;
        const summary = call.args?.summary;
        return typeof summary === 'string' ? summary.trim() : '';
    }
    return '';
}

/**
 * The text of a turn's reply: the model's text, else the `task_complete`
 * summary (some replies give their whole answer there), else ''.
 */
export function resolveReplyText(
    response: string | undefined,
    toolCalls: readonly ReplyToolCall[] | undefined,
): string {
    return response || getTaskCompleteSummary(toolCalls);
}
