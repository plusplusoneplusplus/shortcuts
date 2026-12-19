/**
 * The schedule REST routes became AutomationService RPCs. Many server tests
 * drive schedules over HTTP with a local `request(url, options)` helper; wrap
 * it with `withScheduleRpc` so calls to the removed routes go to the RPC (via
 * the test-only schedule facade) and come back with the old status codes. The
 * API trigger's fire route is still REST, and other URLs pass through.
 */
import type * as http from 'http';
import { Code, ConnectError } from '@connectrpc/connect';
import { AutomationService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createScheduleFacade } from './schedule-rest-facade';

export type RawResponse = { status: number; headers?: http.IncomingHttpHeaders; body: string };
export type RawRequest = (url: string, options?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<RawResponse>;

const ROUTE = /^\/api\/workspaces\/([^/]+)\/schedules(?:\/([^/]+)(?:\/(run|history|move|api-token|events))?)?$/;
const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409,
    [Code.Unavailable]: 503, [Code.DeadlineExceeded]: 504, [Code.Unimplemented]: 503,
};

export function withScheduleRpc(raw: RawRequest): RawRequest {
    return async (url, options = {}) => {
        const parsed = new URL(url);
        const method = (options.method ?? 'GET').toUpperCase();
        const m = ROUTE.exec(parsed.pathname);
        const action = m?.[3];
        const refine = m?.[2] === 'refine' && !action && method === 'POST';
        const handled = m && (refine || (m[2] !== 'refine' && (
            (!m[2] && (method === 'GET' || method === 'POST'))
            || (m[2] && !action && (method === 'PATCH' || method === 'DELETE'))
            || (action === 'run' && method === 'POST') || (action === 'history' && method === 'GET')
            || (action === 'move' && method === 'POST') || (action === 'api-token' && (method === 'POST' || method === 'DELETE'))
            || (action === 'events' && method === 'GET'))));
        if (!m || !handled) {return raw(url, options);}
        const ws = decodeURIComponent(m[1]);
        const id = m[2] ? decodeURIComponent(m[2]) : '';
        const schedules = createScheduleFacade(createCocClient(AutomationService, createCocTransport({ baseUrl: `${parsed.protocol}//${parsed.host}` })));
        const reply = (status: number, json: unknown): RawResponse => ({ status, headers: {}, body: JSON.stringify(json) });
        let body: Record<string, unknown> = {};
        try { body = options.body ? JSON.parse(options.body) as Record<string, unknown> : {}; } catch { return reply(400, { error: 'Invalid JSON' }); }
        try {
            if (refine) {
                if (typeof body.instructions !== 'string' || !body.instructions.trim()) {return reply(400, { error: 'Missing required field: instructions' });}
                return reply(200, await schedules.refine(ws, {
                    instructions: body.instructions,
                    hint: typeof body.hint === 'string' ? body.hint : undefined,
                    model: typeof body.model === 'string' ? body.model : undefined,
                }));
            }
            if (!id) {return method === 'GET' ? reply(200, { schedules: await schedules.list(ws) }) : reply(201, await schedules.create(ws, body));}
            if (method === 'DELETE' && !action) {return reply(200, await schedules.delete(ws, id));}
            if (action === 'run') {return reply(200, await schedules.run(ws, id, { text: typeof body.text === 'string' ? body.text : undefined }));}
            if (action === 'history') {return reply(200, { history: await schedules.history(ws, id) });}
            if (action === 'move') {
                if (body.destination !== 'user' && body.destination !== 'repo') {return reply(400, { error: 'Invalid destination. Must be "user" or "repo".' });}
                return reply(200, await schedules.move(ws, id, body.destination));
            }
            if (action === 'api-token') {return method === 'POST' ? reply(201, await schedules.createApiToken(ws, id)) : reply(200, await schedules.deleteApiToken(ws, id));}
            if (action === 'events') {return reply(200, await schedules.events(ws, id));}
            return reply(200, await schedules.update(ws, id, body));
        } catch (error) {
            if (error instanceof ConnectError) {return reply(STATUS[error.code] ?? 500, { error: error.rawMessage });}
            if (error instanceof RangeError) {return reply(400, { error: error.message });}
            throw error;
        }
    };
}
