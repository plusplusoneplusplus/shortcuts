/**
 * The old chat read REST routes (`GET /api/processes`, `/summaries` and `/:id`) for router-level suites that
 * check a chat after a change, or fake a remote server. They answer what the suite's store holds; the real
 * reads are ChatService's, in coc-server.
 */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { parseQueryParams, sendJSON } from '../../src/server/core/api-handler';
import { handleAPIError, notFound } from '../../src/server/errors';
import type { Route } from '../../src/server/types';

/** Adds the read routes to `routes`, ahead of those there. */
export function registerChatReadTestRoutes(routes: Route[], { store }: { store: ProcessStore }): void {
    const read = (pattern: Route['pattern'], answer: (url: string, id: string) => Promise<unknown>): Route => ({
        method: 'GET',
        pattern,
        handler: async (req, res, match) => {
            const found = await answer(req.url ?? '/', decodeURIComponent(match?.[1] ?? ''));
            if (found) {sendJSON(res, 200, found);} else {handleAPIError(res, notFound('Process'));}
        },
    });
    routes.unshift(
        read('/api/processes/summaries', async url => {
            const { entries, total } = await store.getProcessSummaries!(parseQueryParams(url));
            return { summaries: entries, total };
        }),
        read('/api/processes', async url => {
            const processes = await store.getAllProcesses(parseQueryParams(url));
            return { processes, total: processes.length };
        }),
        read(/^\/api\/processes\/([^/]+)$/, async (url, id) => {
            const { workspaceId } = parseQueryParams(url);
            const limit = Number(new URL(url, 'http://x').searchParams.get('turnsLimit'));
            const get = async (one: string) => (limit ? (await store.getProcessHistory(one, workspaceId, { limit }))?.process : store.getProcess(one, workspaceId));
            const process = await get(id) ?? await get(id.replace(/^queue_/, ''));
            return process && { process };
        }),
    );
}
