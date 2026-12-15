import { vi } from 'vitest';

// The live log goes over ServerService.WatchLogs (api/logs). Component tests
// fake it the REST-era way: an EventSource on `${apiBase}/logs/stream`
// emitting `history`, `log-entry` and `heartbeat` events. Route
// `openLogStream` there. Tests of api/logs itself call `vi.unmock` on this
// module.
vi.mock('../../src/react/api/logs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/logs')>();
    return {
        ...actual,
        openLogStream: ((target: { apiBase: string }, filter: { sessionId?: string }, handlers: Parameters<typeof actual.openLogStream>[2]) => {
            const params = filter.sessionId ? `?sessionId=${encodeURIComponent(filter.sessionId)}` : '';
            const es = new EventSource(`${target.apiBase}/logs/stream${params}`);
            es.addEventListener('history', (e: MessageEvent) => {
                try { handlers.onHistory(JSON.parse(e.data)); handlers.onAlive(); } catch { /* ignore */ }
            });
            es.addEventListener('log-entry', (e: MessageEvent) => {
                try { handlers.onEntries([JSON.parse(e.data)]); } catch { /* ignore */ }
            });
            es.addEventListener('heartbeat', () => handlers.onAlive());
            es.onopen = () => handlers.onAlive();
            es.onerror = () => { es.close(); handlers.onClosed(); };
            return () => es.close();
        }) as typeof actual.openLogStream,
    };
});
