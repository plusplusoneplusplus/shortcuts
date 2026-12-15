/**
 * The old chat read REST routes (`GET /api/processes`, `/summaries`,
 * `/search`, `/:id`, `/:id/turns`, `/:id/stream`), rebuilt over the shared
 * `createChatReadOps` and `streamChatActivity`, for router-level suites
 * written against that wire. Production serves these reads only through
 * ChatService (GetChat, ListChats, ListMessages, SearchChats) and the stream
 * through EventService.Watch; this exercises the same ops.
 */

import * as url from 'url';
import { createChatReadOps, type ChatReadOpsDeps } from '../../src/server/processes/chat-read-ops';
import { parseChatHistoryQuery, readChatHistory } from '../../src/server/processes/chat-history-read-model';
import { parseIncludeFields, parseQueryParams } from '../../src/server/core/api-handler';
import { handleAPIError, notFound } from '../../src/server/errors';
import { createRoute } from '../../src/server/routes/route-utils';
import type { Route } from '../../src/server/types';
import { handleProcessStream } from './sse-chat-stream';

/** Adds the read routes to `routes`. Register after the app's routes, as the server used to. */
export function registerChatReadTestRoutes(routes: Route[], deps: ChatReadOpsDeps): void {
    const { store } = deps;
    const reads = createChatReadOps(deps);
    const read: Route[] = [];

    read.push(createRoute({
        method: 'GET',
        pattern: '/api/processes/summaries',
        handler: async ({ req }) => reads.summaries(parseQueryParams(req.url || '/')),
    }));

    read.push(createRoute({
        method: 'GET',
        pattern: '/api/processes',
        handler: async ({ req }) => {
            return reads.list(parseQueryParams(req.url || '/'));
        },
    }));

    read.push(createRoute({
        method: 'GET',
        pattern: '/api/processes/search',
        handler: async ({ req }) => {
            const parsed = url.parse(req.url || '/', true);
            const q = typeof parsed.query.q === 'string' ? parsed.query.q : '';
            const result = await reads.search(q, parseQueryParams(req.url || '/'));
            return result.query ? result : { results: [], total: 0, query: '' };
        },
    }));

    read.push({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/stream$/,
        handler: async (req, res, match) => {
            let id = decodeURIComponent(match![1]);
            const workspaceId = parseQueryParams(req.url || '/').workspaceId;
            const resolved = (await readChatHistory(store, id, workspaceId))?.process;
            if (resolved) {id = resolved.id;}
            return handleProcessStream(req, res, id, store, undefined, undefined, deps.botControlEnabled);
        },
    });

    read.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/turns\/pinned$/,
        handler: async ({ req, res, match }) => {
            const q = parseQueryParams(req.url || '/');
            const pinned = await reads.pinnedTurns(decodeURIComponent(match[1]), q.workspaceId);
            if (!pinned) {return void handleAPIError(res, notFound('Process'));}
            return { turns: pinned.turns };
        },
    }));

    read.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/turns$/,
        handler: async ({ req, res, match }) => {
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            const page = await reads.turns(decodeURIComponent(match[1]), parseQueryParams(req.url || '/').workspaceId, parseChatHistoryQuery(query));
            if (!page) {return void handleAPIError(res, notFound('Process'));}
            return page;
        },
    }));

    read.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)$/,
        handler: async ({ req, res, match }) => {
            const filter = parseQueryParams(req.url || '/');
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            const preview = query.get('preview') === 'true';
            const detail = await reads.get(decodeURIComponent(match[1]), {
                workspaceId: filter.workspaceId,
                exclude: filter.exclude,
                includeChildren: parseIncludeFields(req.url || '/').has('children'),
                history: !preview && query.has('turnsLimit') ? parseChatHistoryQuery(query, true) : undefined,
                preview,
            });
            if (!detail) {return void handleAPIError(res, notFound('Process'));}
            return detail;
        },
    }));

    // Ahead of the app's routes, as the server registered them first.
    routes.unshift(...read);
}

/** Read deps from a `registerApiProcessRoutes` context (bot control follows its live feature flag). */
export function chatReadDepsOf(ctx: {
    store: ChatReadOpsDeps['store'];
    bridge?: unknown;
    dataDir?: string;
    getLiveFeatureFlags?: () => { botManagedConversationsEnabled?: boolean } | undefined;
}): ChatReadOpsDeps {
    return {
        store: ctx.store,
        bridge: ctx.bridge as ChatReadOpsDeps['bridge'],
        dataDir: ctx.dataDir,
        botControlEnabled: () => ctx.getLiveFeatureFlags?.()?.botManagedConversationsEnabled === true,
    };
}
