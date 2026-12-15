/**
 * Runs a request written against the old repo-group routes
 * (`POST /api/repo-groups`, `GET`/`PATCH`/`DELETE /api/repo-groups/:id`,
 * `POST /api/repo-groups/:id/threads`, `GET /api/repo-groups/access`)
 * through ProjectService on the same server (the repo-groups compat facade),
 * and answers in that wire's shape: the HTTP status the route used to send
 * and its JSON body, including the old body checks (400) the RPC can't
 * express.
 *
 * Those routes are gone; this keeps the repo-group suites' scenarios running
 * end to end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, RepoAccessSchema, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRepoGroupsFacade } from './repo-groups-facade';

export interface RepoGroupWireResponse {
    status: number;
    body: string;
    headers: Record<string, string>;
    rawBody: Buffer;
}

const ITEM = /^\/api\/repo-groups\/([^/]+)$/;
const THREADS = /^\/api\/repo-groups\/([^/]+)\/threads$/;

/** Whether a request names one of the old repo-group CRUD routes. */
export function isRepoGroupWireRequest(url: string, method = 'GET'): boolean {
    const { pathname } = new URL(url, 'http://x');
    const m = method.toUpperCase();
    if (pathname === '/api/repo-groups') {return m === 'POST';}
    if (pathname === '/api/repo-groups/access') {return m === 'GET';}
    if (THREADS.test(pathname)) {return m === 'POST';}
    return ITEM.test(pathname) && (m === 'GET' || m === 'PATCH' || m === 'DELETE');
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.FailedPrecondition]: 409,
};

const REST_CODE: Record<number, string> = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 409: 'CONFLICT' };

function reply(status: number, body?: unknown): RepoGroupWireResponse {
    const text = body === undefined ? '' : JSON.stringify(body);
    return { status, body: text, rawBody: Buffer.from(text), headers: body === undefined ? {} : { 'content-type': 'application/json' } };
}

function parse(body: unknown): Record<string, unknown> | undefined {
    if (body === undefined || body === null || body === '') {return {};}
    if (typeof body !== 'string') {return body as Record<string, unknown>;}
    try { return JSON.parse(body) as Record<string, unknown>; } catch { return undefined; }
}

const isStringArray = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
const isMapOf = (v: unknown, type: 'string' | 'boolean') =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(x => typeof x === type);
const APPEARANCE_KEY = /^[a-z][a-z0-9-]{0,31}$/;

/** The old routes' JSON body checks, which the RPC's typed messages can't express. */
function bodyError(body: Record<string, unknown>, create: boolean): string | undefined {
    if (create && (typeof body.name !== 'string' || body.members === undefined)) {return 'Missing required fields: name, members';}
    if (!create && body.name !== undefined && typeof body.name !== 'string') {return 'name must be a string';}
    if (body.members !== undefined && !isStringArray(body.members)) {return 'members must be an array of workspace IDs';}
    if (body.descriptions !== undefined && !isMapOf(body.descriptions, 'string')) {return 'descriptions must be an object of workspace ID to string';}
    if (body.readOnly !== undefined && !isMapOf(body.readOnly, 'boolean')) {return 'readOnly must be an object of workspace ID to boolean';}
    if (body.runOn !== undefined && body.runOn !== null
        && (typeof body.runOn !== 'object' || typeof (body.runOn as { serverId?: unknown }).serverId !== 'string' || !(body.runOn as { serverId: string }).serverId.trim())) {
        return 'runOn must be null or { serverId }';
    }
    if (create) {return undefined;}
    if (body.sandboxSetup !== undefined && (typeof body.sandboxSetup !== 'object' || body.sandboxSetup === null || Array.isArray(body.sandboxSetup))) {
        return 'sandboxSetup must be an object of workspace ID to { command, copy } or null';
    }
    for (const field of ['icon', 'color'] as const) {
        const v = body[field];
        if (v !== undefined && v !== null && !(typeof v === 'string' && APPEARANCE_KEY.test(v))) {return `${field} must be a short lowercase key or null`;}
    }
    if (body.archived !== undefined && typeof body.archived !== 'boolean') {return 'archived must be a boolean';}
    if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== 'string') {return 'instructions must be a string or null';}
    if (body.models !== undefined && (typeof body.models !== 'object' || body.models === null || Array.isArray(body.models))) {return 'models must be an object of { orchestrator, threads }';}
    if (body.usageLimitAutoRetry !== undefined && body.usageLimitAutoRetry !== null && typeof body.usageLimitAutoRetry !== 'boolean') {return 'usageLimitAutoRetry must be a boolean or null';}
    if (body.memberChatsInRepos !== undefined && typeof body.memberChatsInRepos !== 'boolean') {return 'memberChatsInRepos must be a boolean';}
    if (body.environmentId !== undefined && body.environmentId !== null && typeof body.environmentId !== 'string') {return 'environmentId must be a string or null';}
    return undefined;
}

/** The writer-conflict codes the old routes sent, by message. */
function conflictCode(message: string, hasConflicts: boolean): string {
    if (hasConflicts) {return 'REPO_GROUP_WRITER_CONFLICT';}
    if (/unresolved member/i.test(message)) {return 'REPO_GROUP_MEMBER_UNRESOLVED';}
    if (/compatible read-only/i.test(message)) {return 'REPO_GROUP_ACCESS_POLICY_CONFLICT';}
    return 'CONFLICT';
}

/** `body` is the JSON text (or object) the old route took. */
export async function repoGroupRequest(url: string, options: { method?: string; body?: unknown } = {}): Promise<RepoGroupWireResponse> {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const facade = createRepoGroupsFacade(createCocClient(ProjectService, createCocTransport({ baseUrl: parsed.origin })));
    const body = parse(options.body);
    if (!body) {return reply(400, { error: 'Invalid JSON body' });}
    try {
        if (parsed.pathname === '/api/repo-groups/access') {
            return reply(200, await facade.access(parsed.searchParams.get('groupId') ?? undefined));
        }
        if (parsed.pathname === '/api/repo-groups') {
            const invalid = bodyError(body, true);
            if (invalid) {return reply(400, { error: invalid, code: 'BAD_REQUEST' });}
            return reply(201, await facade.create(body as never));
        }
        const threads = THREADS.exec(parsed.pathname);
        if (threads) {
            const id = decodeURIComponent(threads[1]);
            const threadId = body.threadId;
            if (threadId !== undefined && (typeof threadId !== 'string' || !threadId || typeof body.resolved !== 'boolean')) {
                return reply(400, { error: 'threadId must be a non-empty string with a boolean resolved', code: 'BAD_REQUEST' });
            }
            return reply(200, await facade.updateThreads(id, typeof threadId === 'string' ? { threadId, resolved: body.resolved as boolean } : { adopt: true }));
        }
        const id = decodeURIComponent(ITEM.exec(parsed.pathname)![1]);
        if (method === 'GET') {return reply(200, await facade.get(id));}
        if (method === 'DELETE') {
            await facade.delete(id);
            return reply(204);
        }
        const invalid = bodyError(body, false);
        if (invalid) {return reply(400, { error: invalid, code: 'BAD_REQUEST' });}
        return reply(200, await facade.update(id, body as never));
    } catch (err) {
        const e = ConnectError.from(err);
        const status = STATUS[e.code] ?? 500;
        const conflicts = e.findDetails(RepoAccessSchema).flatMap(repo => repo.writers.map(w => ({
            workspaceId: repo.repoId,
            ...(w.repoId ? { writerWorkspaceId: w.repoId } : {}),
            writerGroupId: w.projectId,
            writerGroupName: w.projectName,
            writerGroupLink: `#repos/${encodeURIComponent(w.projectId)}`,
            reason: w.reason,
        })));
        const code = status === 409 ? conflictCode(e.rawMessage, conflicts.length > 0) : REST_CODE[status] ?? 'INTERNAL_ERROR';
        return reply(status, { error: e.rawMessage, code, ...(conflicts.length ? { details: { conflicts } } : {}) });
    }
}
