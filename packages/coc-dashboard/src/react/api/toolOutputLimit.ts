import { bareToolName } from '@plusplusoneplusplus/coc-api';

/**
 * How much of each tool call's output a history read brings. A closed card shows a size, a line count and a short
 * preview, so the first 16 KiB is enough; the full text is read when the call is opened (see `chatReads().turn`).
 */
export const TOOL_OUTPUT_LIMIT_BYTES = 16 * 1024;

/**
 * Tools whose results drive cards, relay rows, decisions, artifact and canvas links or file lists. The server
 * keeps their output whole, because the chat renders them without the user opening a call.
 */
export const KEEP_TOOL_OUTPUT_NAMES: readonly string[] = [
    'ask_user', 'task_complete', 'request_decision', 'propose_linked_pull_requests', 'close_decision', 'react', 'start_thread', 'cancel_thread',
    'send_message', 'send_to_conversation', 'update_checklist', 'set_thread_resolved', 'write_artifact',
    'save_artifact_file', 'create_pull_request', 'run_tool_script', 'pad_set', 'task', 'read_agent', 'list_agents',
    'write_agent', 'apply_patch', 'skill',
];

/** Options a history read adds so tool output is cut and attachment bytes are left out (the dashboard reads `turn`). */
export const HISTORY_READ_LIMITS: { toolOutputMaxBytes: number; keepToolNames: string[]; omitAttachmentData: boolean } = {
    toolOutputMaxBytes: TOOL_OUTPUT_LIMIT_BYTES,
    keepToolNames: [...KEEP_TOOL_OUTPUT_NAMES],
    omitAttachmentData: true,
};

const encoder = new TextEncoder();

/**
 * True when `text` has the size of a cut output. The wire carries no "was cut" flag, so a result at the limit
 * (a few bytes short, because a cut never splits a character) may be cut; reading the call settles it.
 */
export function mayBeCutOutput(text: unknown, toolName?: string): boolean {
    if (toolName && KEEP_TOOL_OUTPUT_NAMES.includes(bareToolName(toolName))) {return false;}
    if (typeof text !== 'string' || text.length < TOOL_OUTPUT_LIMIT_BYTES / 4) {return false;}
    return encoder.encode(text).byteLength >= TOOL_OUTPUT_LIMIT_BYTES - 3;
}

const IMAGE_OR_JSON_START = /^\s*(?:data:image\/|[{[])|"type"\s*:\s*"image"|;base64,/;

/**
 * A cut result that holds an image (a data URL or image blocks) or JSON is broken in the middle: its base64 cannot
 * be drawn and its JSON cannot be parsed. Cards use `''` for it until the whole result is read, so they show
 * nothing, never a broken picture, raw base64 or half a document.
 */
export function withoutCutStructuredResult<T extends { result?: string; toolName?: string; name?: string }>(call: T): T {
    return mayBeCutOutput(call.result, call.toolName ?? call.name) && IMAGE_OR_JSON_START.test(call.result as string)
        ? { ...call, result: '' }
        : call;
}
