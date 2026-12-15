/**
 * A controllable EventService.Watch answer for a fake `fetch`: a Connect JSON
 * server stream the test feeds with `push` and finishes with `end`.
 */
export interface FakeWatchStream {
    response: Response;
    /** The Watch request (proto JSON). */
    request: any;
    push(message: unknown): void;
    end(): void;
}

function frame(flags: number, body: unknown): Uint8Array {
    const json = new TextEncoder().encode(JSON.stringify(body));
    const out = new Uint8Array(5 + json.length);
    out[0] = flags;
    new DataView(out.buffer).setUint32(1, json.length);
    out.set(json, 5);
    return out;
}

export function fakeWatchStream(init?: RequestInit): FakeWatchStream {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let open = true;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    init?.signal?.addEventListener('abort', () => { if (open) { open = false; controller.error(new DOMException('aborted', 'AbortError')); } });
    const raw = init?.body;
    const request = raw ? JSON.parse(new TextDecoder().decode((raw as Uint8Array).subarray(5))) : {};
    return {
        response: new Response(body, { status: 200, headers: { 'content-type': 'application/connect+json' } }),
        request,
        push(message) { if (open) controller.enqueue(frame(0, message)); },
        end() { if (open) { open = false; controller.enqueue(frame(2, {})); controller.close(); } },
    };
}
