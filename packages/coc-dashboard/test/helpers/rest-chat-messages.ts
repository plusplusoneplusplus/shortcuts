/**
 * The old send-message and note-retarget REST calls, for component tests that
 * still fake those routes on fetch. Production goes over ChatService
 * (src/react/api/chatMessages.ts).
 */

type Requester = { request: <T>(path: string, options?: { method?: string; body?: unknown; query?: Record<string, unknown> }) => Promise<T> };

const at = (id: string, suffix: string) => `/processes/${encodeURIComponent(id)}${suffix}`;

export function restChatMessages(client: Requester) {
    return {
        sendMessage: (id: string, request: unknown, query?: { workspace?: string }) => client.request(at(id, '/message'), { method: 'POST', body: request, ...(query ? { query } : {}) }),
        setChatNote: (id: string, request: unknown) => client.request(at(id, '/note'), { method: 'POST', body: request }),
    };
}
