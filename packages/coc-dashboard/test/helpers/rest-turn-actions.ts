/**
 * The old per-turn REST calls (pin, archive, rewind, ask-user-response), for
 * component tests that still fake those routes on fetch. Production goes over
 * ChatService (src/react/api/turnActions.ts).
 */

type Requester = { request: <T>(path: string, options?: { method?: string; body?: unknown }) => Promise<T> };

const at = (id: string, suffix: string) => `/processes/${encodeURIComponent(id)}${suffix}`;

export function restTurnActions(client: Requester) {
    return {
        pinTurn: (id: string, turnIndex: number, pinned: boolean) => client.request(at(id, `/turns/${turnIndex}/pin`), { method: 'PATCH', body: { pinned } }),
        archiveTurn: (id: string, turnIndex: number, archived: boolean) => client.request(at(id, `/turns/${turnIndex}/archive`), { method: 'PATCH', body: { archived } }),
        rewindTurn: (id: string, turnIndex: number) => client.request(at(id, `/turns/${turnIndex}/rewind`), { method: 'POST', body: {} }),
        askUserResponse: (id: string, request: unknown) => client.request(at(id, '/ask-user-response'), { method: 'POST', body: request }),
    };
}
