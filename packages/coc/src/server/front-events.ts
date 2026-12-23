/**
 * Events and queries from `coc-server`, the Rust front (see `front.ts`). An
 * event tells this server what the front did, so state that only this process
 * has stays right; a query asks for something only this process knows. The
 * front calls `POST /__coc_internal/v1/event/<name>` or `…/query/<name>`
 * (`send_event` and `query` in packages/coc-native/rust/server/src/rpc.rs)
 * with a JSON body. Framing and error codes are the internal channel's
 * (`rust/server/src/internal.rs`).
 *
 * Only the names in {@link EVENTS} and {@link FrontQueryHandlers} exist. A request must come from
 * the front itself: a loopback peer with the per-launch secret that the front
 * did not proxy for a client ({@link sentByFront}).
 */
import type * as http from 'http';

import { INTERNAL_PROTOCOL_VERSION, type InternalChannelErrorCode, type ProjectCloneState } from '@plusplusoneplusplus/coc-native';

import { isLoopbackAddress, sentByFront } from './front';
import { readJsonBody } from './shared/router';

const PATH = new RegExp(`^/__coc_internal/v${INTERNAL_PROTOCOL_VERSION}/(event|query)/(.*)$`, 's');
/** Above a live chat message with its HTML. */
const MAX_BODY = 1024 * 1024;

const STATUS = {
    permission_denied: 403, unauthenticated: 401, not_found: 404, method_not_allowed: 405, invalid_argument: 400, internal: 500,
} satisfies Partial<Record<InternalChannelErrorCode, number>>;

/** Every event and the fields of its body, each a non-empty string. */
const EVENTS = {
    /** The front changed a repo with git; `trigger` names the operation for the open pages. */
    'git-changed': ['repoId', 'trigger'],
    /** The front changed a chat's web page comments. */
    'page-comments-changed': ['workspaceId', 'processId'],
    /** The front added, changed or deleted a schedule. */
    'schedule-changed': ['workspaceId', 'scheduleId'],
    /** The front changed the connected accounts. */
    'accounts-changed': [],
    /** The front changed a chat's record; `change` is `renamed` or `updated`. */
    'chat-changed': ['chatId', 'change'],
    /** The front set or took off a message's mark: `pinned`, `unpinned`, `archived` or `unarchived`, at time `at`. */
    'message-marked': ['chatId', 'turnIndex', 'mark', 'at'],
    /** The front saved a repo's preferences. */
    'repo-preferences-changed': ['workspaceId'],
    /** The front created, changed or deleted a project; `action` is `added`, `updated` or `removed`. */
    'project-changed': ['projectId', 'action'],
    /** The front pinned or unpinned a project's threads. */
    'project-pins-changed': ['projectId'],
    /** The front changed the order of the projects. */
    'project-order-changed': [],
    /** The front registered, changed or forgot a repo; `action` is `added`, `updated` or `removed`. */
    'repo-changed': ['repoId', 'action'],
    /** A live event of the Teams chats, a `WatchMessagesResponse` as JSON text. */
    'teams-chats-event': ['event'],
    /** The front found the user's Teams region, and uses it once this is answered. */
    'teams-region-found': ['region'],
} as const;

type EventName = keyof typeof EVENTS;
/** What each event does here; the front waits until it is done. */
export type FrontEventHandlers = { [Name in EventName]: (event: Record<typeof EVENTS[Name][number], string>) => void | Promise<void> };

/**
 * What each query answers, as JSON, from its body; `undefined` refuses the
 * body. An answer never holds a secret.
 */
export interface FrontQueryHandlers {
    /** Which connected account the repo folder `root` uses, and where its tokens are kept. */
    'account-context': (body: Record<string, unknown>) => Promise<object | undefined>;
    /** Where the GitHub tokens are kept. */
    'github-token-store': () => Promise<object>;
    /** `owner/name` of this server's repos on the GitHub host `host`. */
    'github-repos': (body: Record<string, unknown>) => Promise<object | undefined>;
    /** The registered repo a pull request call names (`repos/pr-routes.ts`); null when there is none. */
    'pull-request-scope': (body: Record<string, unknown>) => Promise<object | null | undefined>;
    /** Schedules' runs, folders and project members (`schedule/schedule-context.ts`). */
    'schedule-context': (body: Record<string, unknown>) => Promise<object | undefined>;
    /** What only this process knows of chats (`rpc/chat-context.ts`). */
    'chat-context': (body: Record<string, unknown>) => Promise<object | undefined>;
    /** What a project change is checked against (`workspaces/front-projects.ts`). */
    'project-rules': (body: Record<string, unknown>) => Promise<object | undefined>;
    /** This computer's name and the project repos being cloned (`workspaces/project-repo-clones.ts`). */
    'project-clones': () => Promise<{ hostname: string; clones: Record<string, ProjectCloneState> }>;
    /** This server's data directory, which never changes while it runs. */
    'data-dir': () => Promise<{ dataDir: string }>;
    /** The live settings ExtensionService's handlers go by (`rpc/extension-context.ts`). */
    'extension-context': (body: Record<string, unknown>) => Promise<object | undefined>;
    /** Whether this server hosts sandboxes, and what only it knows of their overview (`rpc/sandbox-service.ts`). */
    'sandbox-context': (body: Record<string, unknown>) => Promise<object | undefined>;
}

type Outcome = { result: unknown } | { error: { code: keyof typeof STATUS; message: string } };

const refuse = (code: keyof typeof STATUS, message: string): Outcome => ({ error: { code, message } });

/** Serves both routes; answers whether the request was for them. */
export function createFrontEventHandler(events: FrontEventHandlers, queries: FrontQueryHandlers): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const onEvent = async (name: EventName, body: Record<string, unknown> | null | undefined): Promise<Outcome> => {
        const fields: readonly string[] = EVENTS[name];
        if (fields.some(field => typeof body?.[field] !== 'string' || !body[field])) {
            return refuse('invalid_argument', `${fields.join(' and ')} are required`);
        }
        const event = Object.fromEntries(fields.map(field => [field, body![field]]));
        await (events[name] as (event: Record<string, unknown>) => void | Promise<void>)(event);
        return { result: null };
    };
    const onQuery = async (name: keyof FrontQueryHandlers, body: Record<string, unknown> | null | undefined): Promise<Outcome> => {
        const result = body && typeof body === 'object' ? await queries[name](body) : undefined;
        return result === undefined ? refuse('invalid_argument', `not a body of \`${name}\``) : { result };
    };
    const run = async (req: http.IncomingMessage, kind: string, name: string): Promise<Outcome> => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {return refuse('permission_denied', 'loopback peers only');}
        if (!sentByFront(req)) {return refuse('unauthenticated', 'not sent by coc-server');}
        if (!Object.keys(kind === 'event' ? EVENTS : queries).includes(name)) {return refuse('not_found', `no ${kind} \`${name}\``);}
        if (req.method !== 'POST') {return refuse('method_not_allowed', 'internal calls are POST');}
        const body = await readJsonBody<Record<string, unknown> | null>(req, MAX_BODY).catch(() => undefined);
        return kind === 'event' ? onEvent(name as EventName, body) : onQuery(name as keyof FrontQueryHandlers, body);
    };
    return (req, res) => {
        const [, kind, name] = PATH.exec(req.url ?? '') ?? [];
        if (kind === undefined) {return false;}
        void run(req, kind, name).catch(() => refuse('internal', `the ${kind} failed`)).then(outcome => {
            res.writeHead('error' in outcome ? STATUS[outcome.error.code] : 200, {
                'content-type': 'application/json', 'x-coc-internal-version': String(INTERNAL_PROTOCOL_VERSION),
            });
            res.end(JSON.stringify(outcome));
        });
        return true;
    };
}
