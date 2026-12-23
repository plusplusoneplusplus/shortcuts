/**
 * Events and queries from `coc-server`, the Rust front (see `front.ts`). An
 * event tells this server what the front did, so state that only this process
 * has stays right; a query asks for something only this process knows. The
 * front calls `POST /__coc_internal/v1/event/<name>` or `…/query/<name>`
 * (`send_event` and `query` in packages/coc-native/rust/server/src/rpc.rs)
 * with a JSON body. Framing and error codes are the internal channel's
 * (`rust/server/src/internal.rs`).
 *
 * Only the names registered exist: each area of this server owns its events
 * and queries and hands them over as a {@link FrontRegistration}, listed in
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

const PATH = new RegExp(`^/__coc_internal/v${INTERNAL_PROTOCOL_VERSION}/(event|query)/(.*)$`, 's');
/** Above a live chat message with its HTML. */
const MAX_BODY = 1024 * 1024;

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

/** The events and queries one area of this server answers, by name. */
export interface FrontRegistration {
    events?: Record<string, FrontEvent>;
    queries?: Record<string, FrontQuery>;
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

/** Serves both routes; answers whether the request was for them. */
export function createFrontEventHandler(registrations: readonly FrontRegistration[]): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const events = byName('event', registrations, r => r.events);
    const queries = byName('query', registrations, r => r.queries);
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
    const run = async (req: http.IncomingMessage, kind: string, name: string): Promise<Outcome> => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {return refuse('permission_denied', 'loopback peers only');}
        if (!sentByFront(req)) {return refuse('unauthenticated', 'not sent by coc-server');}
        const event = kind === 'event' ? events.get(name) : undefined;
        const query = kind === 'event' ? undefined : queries.get(name);
        if (!event && !query) {return refuse('not_found', `no ${kind} \`${name}\``);}
        if (req.method !== 'POST') {return refuse('method_not_allowed', 'internal calls are POST');}
        const body = await readJsonBody<Record<string, unknown> | null>(req, MAX_BODY).catch(() => undefined);
        return event ? onEvent(event, body) : onQuery(name, query!, body);
    };
    return (req, res) => {
        const [, kind, name] = PATH.exec(req.url ?? '') ?? [];
        if (kind === undefined) {return false;}
        void run(req, kind, name).catch(error => {
            getServerLogger().error({ err: error }, 'Internal request handler error');
            return refuse('internal', `the ${kind} failed`);
        }).then(outcome => {
            res.writeHead('error' in outcome ? STATUS[outcome.error.code] : 200, {
                'content-type': 'application/json', 'x-coc-internal-version': String(INTERNAL_PROTOCOL_VERSION),
            });
            res.end(JSON.stringify(outcome));
        }).catch(error => respondToRequestError(req, res, error));
        return true;
    };
}
