/** Server-sent event frame parsing, shared by the dashboard and the server. */

import type { SseFrame, SseBuffer } from './chat/generated-types';
export type { SseFrame, SseBuffer } from './chat/generated-types';

/** Parse one block. Metadata and comments alone do not dispatch an event. */
export function parseSseBlock(block: string): SseFrame | null {
    let event: string | undefined;
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('id:')) id = line.slice(3).trim();
        // Preserve payload trailing whitespace; retain CoC's trimStart convention.
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    return data.length ? { event, data: data.join('\n'), id } : null;
}

/** Parse complete LF/CRLF frames, leaving the incomplete tail for the next chunk. */
export function parseSseBuffer(buffer: string): SseBuffer {
    const blocks = buffer.split(/\r?\n\r?\n/);
    const rest = blocks.pop()!;
    const frames: SseFrame[] = [];
    for (const block of blocks) {
        const frame = parseSseBlock(block);
        if (frame) frames.push(frame);
    }
    return { frames, rest };
}
