/**
 * The old `/api/processes/:id` REST calls for chat settings, for component
 * tests that still fake those routes on fetch. Production goes over
 * ChatService (src/react/api/chatSettings.ts).
 */

type Requester = { request: <T>(path: string, options?: { method?: string; query?: Record<string, unknown>; body?: unknown }) => Promise<T> };

const at = (id: string, suffix = '') => `/processes/${encodeURIComponent(id)}${suffix}`;
const q = (query: unknown) => (query && typeof query === 'object' ? query as Record<string, unknown> : undefined);

export function restChatSettings(client: Requester) {
    return {
        update: (id: string, updates: unknown, query?: unknown) => client.request(at(id), { method: 'PATCH', query: q(query), body: updates }),
        patchMetadata: (id: string, patch: unknown, query?: unknown) => client.request(at(id), { method: 'PATCH', query: q(query), body: { metadataPatch: patch } }),
        delete: (id: string, query?: unknown) => client.request(at(id), { method: 'DELETE', query: q(query) }),
        cancel: (id: string, query?: unknown) => client.request(at(id, '/cancel'), { method: 'POST', query: q(query) }),
        compact: (id: string, instructions?: string, query?: unknown) => client.request(at(id, '/compact'), {
            method: 'POST', query: q(query), body: instructions?.trim() ? { customInstructions: instructions.trim() } : {},
        }),
        cancelCompaction: (id: string, query?: unknown) => client.request(at(id, '/compact'), { method: 'DELETE', query: q(query) }),
        cancelUsageLimitRetry: (id: string) => client.request(at(id, '/usage-limit-retry'), { method: 'DELETE' }),
        resumeAfterRestartNow: (id: string) => client.request(at(id, '/restart-resume/now'), { method: 'POST', body: {} }),
        cancelRestartResume: (id: string) => client.request(at(id, '/restart-resume'), { method: 'DELETE' }),
        updateAutoCompact: (id: string, settings: unknown, query?: unknown) => client.request(at(id, '/auto-compact'), { method: 'PUT', query: q(query), body: settings }),
        resumeAutoCompact: (id: string, query?: unknown) => client.request(at(id, '/auto-compact/resume'), { method: 'POST', query: q(query), body: {} }),
        getPad: (id: string, query?: unknown) => client.request(at(id, '/pad'), { query: q(query) }),
        updatePad: (id: string, pad: unknown, query?: unknown) => client.request(at(id, '/pad'), { method: 'PUT', query: q(query), body: pad }),
    };
}
