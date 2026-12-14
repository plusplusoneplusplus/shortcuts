import { clone } from '@bufbuild/protobuf';
import { PartSchema, MessageSchema, type Message, type Part } from './gen/coc/v1/chat_pb';

/** Cut a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function cutUtf8(text: string, maxBytes: number): string {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maxBytes) {return text;}
    return new TextDecoder().decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD$/, '');
}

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
export function limitPartToolOutput(part: Part, maxBytes: number | undefined): Part {
    if (maxBytes === undefined || part.kind.case !== 'toolCall') {return part;}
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
export function limitToolOutputs(message: Message, maxBytes: number | undefined): Message {
    if (maxBytes === undefined || !message.parts.some(p => p.kind.case === 'toolCall')) {return message;}
    const next = clone(MessageSchema, message);
    next.parts = next.parts.map(p => limitPartToolOutput(p, maxBytes));
    return next;
}
