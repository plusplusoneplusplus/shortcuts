import type { ServerResponse } from 'node:http';

export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
});

export function writeSseHeaders(res: ServerResponse, extra?: Record<string, string>): void {
    res.writeHead(200, { ...SSE_HEADERS, ...extra });
}

/** Success means written, independent of Node's backpressure signal. */
export function writeNamedEvent(res: ServerResponse, event: string, data: unknown): boolean {
    if (res.destroyed || res.writableEnded) return false;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
}

/** Data-only streams also tolerate a write racing with disconnection. */
export function writeDataEvent(res: ServerResponse, data: Record<string, unknown>): boolean {
    if (res.destroyed || res.writableEnded) return false;
    try {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        return true;
    } catch {
        return false;
    }
}
