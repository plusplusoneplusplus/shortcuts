/**
 * Events and questions from `coc-server`, the Rust front (see `front.ts`). An
 * event tells this server what the front did, so state that only this process
 * has stays right; a question asks for such state. The front calls
 * `POST /__coc_internal/v1/event/<name>` or `.../query/<name>` (`send_event`
 * and `query` in packages/coc-native/rust/server/src/rpc.rs) with a JSON body.
 * Framing and error codes are the internal channel's
 * (`rust/server/src/internal.rs`).
 *
 * Only the names in {@link EVENTS} and {@link QUERIES} exist. A request must come from
 * the front itself: a loopback peer with the per-launch secret that the front
 * did not proxy for a client ({@link sentByFront}).
 */
import type * as http from 'http';

import { INTERNAL_PROTOCOL_VERSION, type InternalChannelErrorCode } from '@plusplusoneplusplus/coc-native';

import { isLoopbackAddress, sentByFront } from './front';
import { readJsonBody } from './shared/router';

const PATH_PREFIX = `/__coc_internal/v${INTERNAL_PROTOCOL_VERSION}/`;
const PATH = /^(event|query)\/([^/]+)$/;
const MAX_BODY = 64 * 1024;

const STATUS = {
    permission_denied: 403, unauthenticated: 401, not_found: 404, method_not_allowed: 405, invalid_argument: 400, internal: 500,
} satisfies Partial<Record<InternalChannelErrorCode, number>>;

/** Every event and the fields of its body, each a non-empty string. */
const EVENTS = {
    /** The front changed a chat's web page comments. */
    'page-comments-changed': ['workspaceId', 'processId'],
} as const;

/** Every question and the fields of its body. An answer never holds a secret. */
const QUERIES = {
    /** Which connected account a repo folder uses, and where its tokens are kept. */
    'account-context': ['root'],
} as const;

type EventName = keyof typeof EVENTS;
type QueryName = keyof typeof QUERIES;
/** What each event does here. */
export type FrontEventHandlers = { [Name in EventName]: (event: Record<typeof EVENTS[Name][number], string>) => void };
/** What answers each question. */
export type FrontQueryHandlers = { [Name in QueryName]: (query: Record<typeof QUERIES[Name][number], string>) => Promise<unknown> };

type Outcome = { result: unknown } | { error: { code: keyof typeof STATUS; message: string } };

const refuse = (code: keyof typeof STATUS, message: string): Outcome => ({ error: { code, message } });

/** Serves the event and query routes; answers whether the request was for them. */
export function createFrontEventHandler(events: FrontEventHandlers, queries: FrontQueryHandlers): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const run = async (req: http.IncomingMessage, path: string): Promise<Outcome> => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {return refuse('permission_denied', 'loopback peers only');}
        if (!sentByFront(req)) {return refuse('unauthenticated', 'not sent by coc-server');}
        const [, kind, name] = PATH.exec(path) ?? [];
        const names: Record<string, readonly string[]> = kind === 'query' ? QUERIES : EVENTS;
        if (!kind || !Object.keys(names).includes(name)) {return refuse('not_found', `no internal call \`${path}\``);}
        if (req.method !== 'POST') {return refuse('method_not_allowed', 'internal calls are POST');}
        const body = await readJsonBody<Record<string, unknown> | null>(req, MAX_BODY).catch(() => undefined);
        const fields = names[name];
        if (fields.some(field => typeof body?.[field] !== 'string' || !body[field])) {
            return refuse('invalid_argument', `${fields.join(' and ')} are required`);
        }
        const input = Object.fromEntries(fields.map(field => [field, body![field]]));
        if (kind === 'query') {return { result: await (queries[name as QueryName] as (query: Record<string, unknown>) => Promise<unknown>)(input) };}
        (events[name as EventName] as (event: Record<string, unknown>) => void)(input);
        return { result: null };
    };
    return (req, res) => {
        const url = req.url ?? '';
        if (!url.startsWith(PATH_PREFIX)) {return false;}
        void run(req, url.slice(PATH_PREFIX.length)).catch(() => refuse('internal', 'the call failed')).then(outcome => {
            res.writeHead('error' in outcome ? STATUS[outcome.error.code] : 200, {
                'content-type': 'application/json', 'x-coc-internal-version': String(INTERNAL_PROTOCOL_VERSION),
            });
            res.end(JSON.stringify(outcome));
        });
        return true;
    };
}
