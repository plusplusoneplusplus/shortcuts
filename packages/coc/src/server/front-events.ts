/**
 * Events from `coc-server`, the Rust front (see `front.ts`): it tells this
 * server what it did, so state that only this process has stays right. The
 * front calls `POST /__coc_internal/v1/event/<name>` (`send_event` in
 * packages/coc-native/rust/server/src/rpc.rs) with a JSON body. Framing and
 * error codes are the internal channel's (`rust/server/src/internal.rs`).
 *
 * Only the names in {@link EVENTS} exist. A request must come from
 * the front itself: a loopback peer with the per-launch secret that the front
 * did not proxy for a client ({@link sentByFront}).
 */
import type * as http from 'http';

import { INTERNAL_PROTOCOL_VERSION, type InternalChannelErrorCode } from '@plusplusoneplusplus/coc-native';

import { isLoopbackAddress, sentByFront } from './front';
import { readJsonBody } from './shared/router';

const PATH_PREFIX = `/__coc_internal/v${INTERNAL_PROTOCOL_VERSION}/event/`;
const MAX_BODY = 64 * 1024;

const STATUS = {
    permission_denied: 403, unauthenticated: 401, not_found: 404, method_not_allowed: 405, invalid_argument: 400, internal: 500,
} satisfies Partial<Record<InternalChannelErrorCode, number>>;

/** Every event and the fields of its body, each a non-empty string. */
const EVENTS = {
    /** The front changed a repo with git; `trigger` names the operation for the open pages. */
    'git-changed': ['repoId', 'trigger'],
    /** The front changed a chat's web page comments. */
    'page-comments-changed': ['workspaceId', 'processId'],
} as const;

type EventName = keyof typeof EVENTS;
/** What each event does here. */
export type FrontEventHandlers = { [Name in EventName]: (event: Record<typeof EVENTS[Name][number], string>) => void };

type Outcome = { result: null } | { error: { code: keyof typeof STATUS; message: string } };

const refuse = (code: keyof typeof STATUS, message: string): Outcome => ({ error: { code, message } });

/** Serves the event route; answers whether the request was for it. */
export function createFrontEventHandler(handlers: FrontEventHandlers): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const run = async (req: http.IncomingMessage, name: string): Promise<Outcome> => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {return refuse('permission_denied', 'loopback peers only');}
        if (!sentByFront(req)) {return refuse('unauthenticated', 'not sent by coc-server');}
        if (!Object.keys(EVENTS).includes(name)) {return refuse('not_found', `no event \`${name}\``);}
        if (req.method !== 'POST') {return refuse('method_not_allowed', 'internal calls are POST');}
        const body = await readJsonBody<Record<string, unknown> | null>(req, MAX_BODY).catch(() => undefined);
        const fields: readonly string[] = EVENTS[name as EventName];
        if (fields.some(field => typeof body?.[field] !== 'string' || !body[field])) {
            return refuse('invalid_argument', `${fields.join(' and ')} are required`);
        }
        const event = Object.fromEntries(fields.map(field => [field, body![field]]));
        (handlers[name as EventName] as (event: Record<string, unknown>) => void)(event);
        return { result: null };
    };
    return (req, res) => {
        const url = req.url ?? '';
        if (!url.startsWith(PATH_PREFIX)) {return false;}
        void run(req, url.slice(PATH_PREFIX.length)).catch(() => refuse('internal', 'the event failed')).then(outcome => {
            res.writeHead('error' in outcome ? STATUS[outcome.error.code] : 200, {
                'content-type': 'application/json', 'x-coc-internal-version': String(INTERNAL_PROTOCOL_VERSION),
            });
            res.end(JSON.stringify(outcome));
        });
        return true;
    };
}
