/**
 * MCP server sign-ins over ExtensionService (List/Get/Create/Update/
 * DeleteMcpAuthRequest), answering in the REST-era `/api/mcp-oauth` shapes
 * the settings panel and the chat prompt read.
 *
 * `mcpAuthApi(target)` is the typed surface; `mcpAuthRequest(client)` takes
 * the old `/mcp-oauth/...` paths (with `?workspaceId=&processId=` owner
 * guards) so the chat prompt can keep addressing requests by path.
 */

import { ConnectError } from '@connectrpc/connect';
import { ExtensionService, McpAuthStatus, type McpAuthRequest } from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export interface McpAuthRecord {
    id: string;
    serverName: string;
    serverUrl: string;
    authorizationUrl?: string;
    processId?: string;
    workspaceId?: string;
    status: 'pending' | 'completed' | 'failed';
    createdAt: number;
    updatedAt: number;
    error?: string;
}

export interface McpAuthOwner { workspaceId?: string; processId?: string }

export interface McpAuthStartResult { requestId: string; authorizationUrl?: string; alreadyAuthenticated: boolean }

export interface McpAuthApi {
    list(filter?: McpAuthOwner & { status?: McpAuthRecord['status'] }): Promise<{ items: McpAuthRecord[] }>;
    get(id: string, owner?: McpAuthOwner): Promise<McpAuthRecord>;
    start(input: { serverName: string; workspaceId?: string; force?: boolean }): Promise<McpAuthStartResult>;
    resolve(id: string, status: 'completed' | 'failed', error?: string): Promise<McpAuthRecord>;
    completeAndRetry(id: string, owner?: McpAuthOwner): Promise<McpAuthRecord & { retryEnqueued: boolean }>;
    remove(id: string, owner?: McpAuthOwner): Promise<{ removed: true; id: string }>;
}

const STATUS_NAME: Partial<Record<McpAuthStatus, McpAuthRecord['status']>> = {
    [McpAuthStatus.PENDING]: 'pending', [McpAuthStatus.COMPLETED]: 'completed', [McpAuthStatus.FAILED]: 'failed',
};
const STATUS: Record<McpAuthRecord['status'], McpAuthStatus> = {
    pending: McpAuthStatus.PENDING, completed: McpAuthStatus.COMPLETED, failed: McpAuthStatus.FAILED,
};

function toRecord(r: McpAuthRequest | undefined): McpAuthRecord {
    if (!r) {throw new Error('The server did not answer a sign-in request');}
    return {
        id: r.id, serverName: r.serverName, serverUrl: r.serverUrl,
        ...(r.authorizationUrl ? { authorizationUrl: r.authorizationUrl } : {}),
        ...(r.chatId ? { processId: r.chatId } : {}),
        ...(r.repoId ? { workspaceId: r.repoId } : {}),
        status: STATUS_NAME[r.status] ?? 'pending', createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
        ...(r.error ? { error: r.error } : {}),
    };
}

/** Failures as the CocApiError (status + code) callers already read. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        const ce = ConnectError.from(error);
        const status = ({ 5: 404, 3: 400, 9: 409, 14: 503, 7: 403 } as Record<number, number>)[ce.code] ?? 500;
        throw new CocApiError({ message: ce.rawMessage, status, statusText: '', url: '', code: String(ce.code) });
    }
}

export function mcpAuthApi(target: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> }): McpAuthApi {
    const rpc = createRpcClient(ExtensionService, target);
    const owner = (o?: McpAuthOwner) => ({ repoId: o?.workspaceId ?? '', chatId: o?.processId ?? '' });
    return {
        list: filter => call(async () => ({
            items: (await rpc.listMcpAuthRequests({ ...owner(filter), status: filter?.status ? STATUS[filter.status] : McpAuthStatus.UNSPECIFIED }))
                .requests.map(toRecord),
        })),
        get: (id, o) => call(async () => toRecord((await rpc.getMcpAuthRequest({ id, ...owner(o) })).request)),
        start: input => call(async () => {
            const answer = await rpc.createMcpAuthRequest({ serverName: input.serverName, repoId: input.workspaceId ?? '', force: input.force === true });
            if (answer.alreadyAuthenticated || !answer.request) {return { requestId: '', alreadyAuthenticated: true };}
            return {
                requestId: answer.request.id, alreadyAuthenticated: false,
                ...(answer.request.authorizationUrl ? { authorizationUrl: answer.request.authorizationUrl } : {}),
            };
        }),
        resolve: (id, status, error) => call(async () => toRecord((await rpc.updateMcpAuthRequest({ id, status: STATUS[status], error: error ?? '' })).request)),
        completeAndRetry: (id, o) => call(async () => {
            const answer = await rpc.updateMcpAuthRequest({ id, retry: true, ...owner(o) });
            return { ...toRecord(answer.request), retryEnqueued: answer.retryEnqueued };
        }),
        remove: (id, o) => call(async () => {
            await rpc.deleteMcpAuthRequest({ id, ...owner(o) });
            return { removed: true as const, id };
        }),
    };
}

/** `client.request`-shaped access by the old `/mcp-oauth/...` paths, answered over ExtensionService. */
export function mcpAuthRequest(client: Pick<CocClient, 'options'>): CocClient['request'] {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const api = mcpAuthApi({ apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
    return (async (path: string, options?: { method?: string; body?: unknown }) => {
        const [pathname, search = ''] = path.split('?');
        const params = new URLSearchParams(search);
        const o: McpAuthOwner = { workspaceId: params.get('workspaceId') ?? undefined, processId: params.get('processId') ?? undefined };
        const parts = pathname.replace(/^\/+/, '').split('/').map(decodeURIComponent);
        const method = options?.method ?? 'GET';
        const body = (options?.body ?? {}) as Record<string, unknown>;
        if (parts[0] !== 'mcp-oauth') {throw new Error(`Not an MCP sign-in path: ${path}`);}
        if (parts[1] === 'start' && method === 'POST') {
            return api.start({ serverName: String(body.serverName ?? ''), workspaceId: body.workspaceId as string | undefined, force: body.force === true });
        }
        if (parts[1] !== 'pending') {throw new Error(`Not an MCP sign-in path: ${path}`);}
        const id = parts[2];
        if (!id) {return api.list({ ...o, status: (params.get('status') ?? undefined) as McpAuthRecord['status'] | undefined });}
        if (parts[3] === 'complete-and-retry') {return api.completeAndRetry(id, o);}
        if (parts[3] === 'resolve') {return api.resolve(id, body.status as 'completed' | 'failed', body.error as string | undefined);}
        if (method === 'DELETE') {return api.remove(id, o);}
        return api.get(id, o);
    }) as CocClient['request'];
}
