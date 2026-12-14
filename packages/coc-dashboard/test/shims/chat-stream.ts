import { vi } from 'vitest';

// The chat view's live activity goes over EventService.Watch, but hook and
// component tests fake it with a global `EventSource` and assert on the old
// `/processes/:id/stream` URL. Route `openChatStream` to an EventSource on
// that URL (nothing when the environment has none). Tests of api/chatStream
// itself call `vi.unmock` on it.
vi.mock('../../src/react/api/chatStream', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatStream')>();
    return {
        ...actual,
        openChatStream: ((client: { processes?: { streamUrl?: (id: string, q?: { workspace?: string }) => string } }, processId: string, options: { workspace?: string; warm?: boolean; provider?: string } = {}) => {
            if (typeof EventSource === 'undefined') {
                return { addEventListener() {}, removeEventListener() {}, onerror: null, onopen: null, close() {} };
            }
            const base = client.processes?.streamUrl?.(processId, { workspace: options.workspace })
                ?? `/api/processes/${encodeURIComponent(processId)}/stream`;
            const sep = base.includes('?') ? '&' : '?';
            const url = options.warm ? `${base}${sep}warm=1${options.provider ? `&provider=${encodeURIComponent(options.provider)}` : ''}` : base;
            return new EventSource(url);
        }) as unknown as typeof actual.openChatStream,
    };
});
