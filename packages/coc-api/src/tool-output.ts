import { clone } from '@bufbuild/protobuf';
import { PartSchema, MessageSchema, type Message, type Part } from './gen/coc/v1/chat_pb';

/** Cut a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function cutUtf8(text: string, maxBytes: number): string {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maxBytes) {return text;}
    return new TextDecoder().decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD$/, '');
}

/** A part with its tool output capped (unset cap = unchanged; 0 = no output). Never mutates the input. */
export function limitPartToolOutput(part: Part, maxBytes: number | undefined): Part {
    if (maxBytes === undefined || part.kind.case !== 'toolCall') {return part;}
    const output = cutUtf8(part.kind.value.output, Math.max(0, maxBytes));
    if (output === part.kind.value.output) {return part;}
    const next = clone(PartSchema, part);
    if (next.kind.case === 'toolCall') {next.kind.value.output = output;}
    return next;
}

/** A message with every tool call's output capped, as `ListMessagesRequest.tool_output_max_bytes` asks. */
export function limitToolOutputs(message: Message, maxBytes: number | undefined): Message {
    if (maxBytes === undefined || !message.parts.some(p => p.kind.case === 'toolCall')) {return message;}
    const next = clone(MessageSchema, message);
    next.parts = next.parts.map(p => limitPartToolOutput(p, maxBytes));
    return next;
}
