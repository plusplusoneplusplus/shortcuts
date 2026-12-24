import { clone } from '@bufbuild/protobuf';
import { PartSchema, MessageSchema, type Message, type Part, type ToolCall } from './gen/coc/v1/chat_pb';
import { TurnSchema, type Turn, type TurnToolCall } from './gen/coc/v1/turn_pb';
import { fileEditsOf } from './file-edits';

/** Cut a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function cutUtf8(text: string, maxBytes: number): string {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maxBytes) {return text;}
    return new TextDecoder().decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD$/, '');
}

/**
 * A tool's name without the MCP server prefix it may carry:
 * `mcp__coc_llm_tools__start_thread` and `coc_llm_tools-start_thread` are `start_thread`.
 */
export function bareToolName(name: string): string {
    const afterServer = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
    const dash = afterServer.lastIndexOf('-');
    return dash >= 0 ? afterServer.slice(dash + 1) : afterServer;
}

const keeps = (name: string, keepToolNames: readonly string[]): boolean => {
    const bare = bareToolName(name);
    return keepToolNames.some(k => bareToolName(k) === bare);
};

/** A JSON value with every string cut to `maxBytes` UTF-8 bytes. */
function cutStrings(value: unknown, maxBytes: number): unknown {
    if (typeof value === 'string') {return cutUtf8(value, maxBytes);}
    if (Array.isArray(value)) {return value.map(v => cutStrings(v, maxBytes));}
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutStrings(v, maxBytes)]));
    }
    return value;
}

/**
 * Tool input JSON that stays valid JSON: each string in it is cut to `maxBytes`
 * (file contents, patches and prompts are what make inputs big). Input that is
 * still more than four times the cap after that, or isn't JSON, is dropped.
 */
function limitInputJson(inputJson: string, maxBytes: number): string {
    if (new TextEncoder().encode(inputJson).length <= maxBytes) {return inputJson;}
    let parsed: unknown;
    try { parsed = JSON.parse(inputJson); } catch { return ''; }
    const cut = JSON.stringify(cutStrings(parsed, maxBytes));
    return new TextEncoder().encode(cut).length <= maxBytes * 4 ? cut : '';
}

/**
 * A part with its tool output capped (unset cap = unchanged; 0 = no output),
 * and each string in its input JSON capped the same way. Never mutates the input.
 */
export function limitPartToolOutput(part: Part, maxBytes: number | undefined, keepToolNames: readonly string[] = []): Part {
    if (maxBytes === undefined || part.kind.case !== 'toolCall') {return part;}
    if (keeps(part.kind.value.name, keepToolNames)) {return part;}
    const cap = Math.max(0, maxBytes);
    const output = cutUtf8(part.kind.value.output, cap);
    const inputJson = limitInputJson(part.kind.value.inputJson, cap);
    if (output === part.kind.value.output && inputJson === part.kind.value.inputJson) {return part;}
    const next = clone(PartSchema, part);
    if (next.kind.case === 'toolCall') {
        next.kind.value.output = output;
        next.kind.value.inputJson = inputJson;
    }
    return next;
}

/** A message with every tool call's output capped, as `ListMessagesRequest.tool_output_max_bytes` asks. */
export function limitToolOutputs(message: Message, maxBytes: number | undefined, keepToolNames: readonly string[] = []): Message {
    if (maxBytes === undefined || !message.parts.some(p => p.kind.case === 'toolCall')) {return message;}
    const next = clone(MessageSchema, message);
    next.parts = next.parts.map(p => limitPartToolOutput(p, maxBytes, keepToolNames));
    return next;
}

function addFileEdits(call: ToolCall, maxBytes: number): void {
    call.fileEdits = fileEditsOf(call.inputJson, maxBytes);
    for (const child of call.children) {addFileEdits(child, maxBytes);}
}

/**
 * A message as ListMessages returns it: `limitToolOutputs`, and when the caller
 * asks for tool details, what each file edit changed, read before its input is cut.
 */
export function listedMessage(message: Message, maxBytes: number | undefined, keepToolNames: readonly string[] = []): Message {
    if (!maxBytes || maxBytes < 0) {return limitToolOutputs(message, maxBytes, keepToolNames);}
    const next = clone(MessageSchema, message);
    for (const part of next.parts) {
        if (part.kind.case === 'toolCall') {addFileEdits(part.kind.value, maxBytes);}
    }
    return limitToolOutputs(next, maxBytes, keepToolNames);
}

function limitedCall(call: TurnToolCall, cap: number, keepToolNames: readonly string[]): boolean {
    if (keeps(call.name, keepToolNames)) {return false;}
    const result = call.result === undefined ? undefined : cutUtf8(call.result, cap);
    const error = call.error === undefined ? undefined : cutUtf8(call.error, cap);
    if (result === call.result && error === call.error) {return false;}
    call.result = result;
    call.error = error;
    return true;
}

/**
 * A turn with each tool call's result and error cut to `maxBytes` UTF-8 bytes (unset = unchanged),
 * in `tool_calls` and in the timeline events alike. Call args stay whole: diffs and file edits
 * are built from them. Never mutates the input.
 */
export function limitTurnToolOutputs(turn: Turn, maxBytes: number | undefined, keepToolNames: readonly string[] = []): Turn {
    // A reply still streaming keeps its whole outputs: the live updates carry them whole too.
    if (maxBytes === undefined || turn.streaming) {return turn;}
    const cap = Math.max(0, maxBytes);
    const next = clone(TurnSchema, turn);
    let changed = false;
    for (const call of next.toolCalls) {changed = limitedCall(call, cap, keepToolNames) || changed;}
    for (const entry of next.timeline) {
        if (entry.kind.case === 'tool' && entry.kind.value.call) {
            changed = limitedCall(entry.kind.value.call, cap, keepToolNames) || changed;
        }
    }
    return changed ? next : turn;
}
