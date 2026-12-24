/**
 * Events and queries from `coc-server`, the Rust front (see `front.ts`). An
 * event tells this server what the front did, so state that only this process
 * has stays right; a query asks for something only this process knows; a
 * stream reports what happens here for as long as the front keeps it open. The
 * front calls `POST /__coc_internal/v1/event/<name>`, `…/query/<name>` or
 * `…/stream/<name>` (`send_event`, `query` and `stream` in
 * packages/coc-native/rust/server/src/rpc.rs) with a JSON body. Framing and
 * error codes are the internal channel's (`rust/server/src/internal.rs`); a
 * stream answers with one JSON value per line.
 *
 * Only the names registered exist: each area of this server owns its events,
 * queries and streams and hands them over as a {@link FrontRegistration}, listed in
 * `front-registrations.ts`. A request must come from the front itself: a
 * loopback peer with the per-launch secret that the front did not proxy for a
 * client ({@link sentByFront}).
 */
import type * as http from 'http';

import { INTERNAL_PROTOCOL_VERSION, type InternalChannelErrorCode } from '@plusplusoneplusplus/coc-native';

import { isLoopbackAddress, sentByFront } from './front';
import { readJsonBody } from './shared/router';
import { getServerLogger } from './logging/server-logger';
import { respondToRequestError } from './shared/request-boundary';

const PATH = new RegExp(`^/__coc_internal/v${INTERNAL_PROTOCOL_VERSION}/(event|query|stream)/(.*)$`, 's');
/** Above a new chat with its files; coc-server's limit (`rust/server/src/internal.rs`). */
const MAX_BODY = 144 * 1024 * 1024;

const STATUS = {
    permission_denied: 403, unauthenticated: 401, not_found: 404, method_not_allowed: 405, invalid_argument: 400, internal: 500,
} satisfies Partial<Record<InternalChannelErrorCode, number>>;

/** An event: the fields of its body, each a non-empty string, and what it does here; the front waits until it is done. */
export interface FrontEvent {
    fields: readonly string[];
    handle(event: Record<string, string>): void | Promise<void>;
}

/**
 * What a query answers, as JSON, from its body; `undefined` refuses the
 * body. An answer never holds a secret.
 */
export type FrontQuery = (body: Record<string, unknown>) => Promise<unknown>;

/**
 * A stream: `send` writes one line. Must be listening when it returns, since
 * the front counts on hearing everything after that. Returns what to do once
 * the front has closed the stream; `undefined` refuses the body.
 */
export type FrontStream = (body: Record<string, unknown>, send: (line: unknown) => void) => (() => void) | undefined;

/** The events, queries and streams one area of this server answers, by name. */
export interface FrontRegistration {
    events?: Record<string, FrontEvent>;
    queries?: Record<string, FrontQuery>;
    streams?: Record<string, FrontStream>;
}

/** Every name once; a name registered twice stops the start. */
function byName<T>(kind: string, registrations: readonly FrontRegistration[], of: (r: FrontRegistration) => Record<string, T> | undefined): Map<string, T> {
    const found = new Map<string, T>();
    for (const registration of registrations) {
        for (const [name, entry] of Object.entries(of(registration) ?? {})) {
            if (found.has(name)) {throw new Error(`the front ${kind} \`${name}\` is registered twice`);}
            found.set(name, entry);
        }
    }
    return found;
}

type Outcome = { result: unknown } | { error: { code: keyof typeof STATUS; message: string } };

const refuse = (code: keyof typeof STATUS, message: string): Outcome => ({ error: { code, message } });

/** Serves the three routes; answers whether the request was for them. */
export function createFrontEventHandler(registrations: readonly FrontRegistration[]): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const events = byName('event', registrations, r => r.events);
    const queries = byName('query', registrations, r => r.queries);
    const streams = byName('stream', registrations, r => r.streams);
    const version = { 'x-coc-internal-version': String(INTERNAL_PROTOCOL_VERSION) };
    const onEvent = async ({ fields, handle }: FrontEvent, body: Record<string, unknown> | null | undefined): Promise<Outcome> => {
        if (fields.some(field => typeof body?.[field] !== 'string' || !body[field])) {
            return refuse('invalid_argument', `${fields.join(' and ')} are required`);
        }
        const event = Object.fromEntries(fields.map(field => [field, body![field] as string]));
        await handle(event);
        return { result: null };
    };
    const onQuery = async (name: string, query: FrontQuery, body: Record<string, unknown> | null | undefined): Promise<Outcome> => {
        const result = body && typeof body === 'object' ? await query(body) : undefined;
        return result === undefined ? refuse('invalid_argument', `not a body of \`${name}\``) : { result };
    };
    /** Opens the stream on `res`, or answers why not. */
    const onStream = (name: string, stream: FrontStream, body: Record<string, unknown> | null | undefined, res: http.ServerResponse): Outcome | undefined => {
        const open = () => {
            if (res.headersSent) {return;}
            res.writeHead(200, { 'content-type': 'application/x-ndjson', ...version });
            res.flushHeaders();
        };
        const stop = body && typeof body === 'object' ? stream(body, line => {
            if (res.destroyed) {return;}
            open();
            res.write(`${JSON.stringify(line)}\n`);
        }) : undefined;
        if (!stop) {return refuse('invalid_argument', `not a body of \`${name}\``);}
        open();
        if (res.destroyed) {stop();} else {res.once('close', stop);}
        return undefined;
    };
    /** The answer, or nothing for a stream that is open. */
    const run = async (req: http.IncomingMessage, res: http.ServerResponse, kind: string, name: string): Promise<Outcome | undefined> => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {return refuse('permission_denied', 'loopback peers only');}
        if (!sentByFront(req)) {return refuse('unauthenticated', 'not sent by coc-server');}
        const event = kind === 'event' ? events.get(name) : undefined;
        const query = kind === 'query' ? queries.get(name) : undefined;
        const stream = kind === 'stream' ? streams.get(name) : undefined;
        if (!event && !query && !stream) {return refuse('not_found', `no ${kind} \`${name}\``);}
        if (req.method !== 'POST') {return refuse('method_not_allowed', 'internal calls are POST');}
        const body = await readJsonBody<Record<string, unknown> | null>(req, MAX_BODY).catch(() => undefined);
        if (stream) {return onStream(name, stream, body, res);}
        return event ? onEvent(event, body) : onQuery(name, query!, body);
    };
    return (req, res) => {
        const [, kind, name] = PATH.exec(req.url ?? '') ?? [];
        if (kind === undefined) {return false;}
        void run(req, res, kind, name).catch(error => {
            getServerLogger().error({ err: error }, 'Internal request handler error');
            return refuse('internal', `the ${kind} failed`);
        }).then(outcome => {
            if (!outcome) {return;}
            res.writeHead('error' in outcome ? STATUS[outcome.error.code] : 200, {
                'content-type': 'application/json', ...version,
            });
            res.end(JSON.stringify(outcome));
        }).catch(error => respondToRequestError(req, res, error));
        return true;
    };
}
