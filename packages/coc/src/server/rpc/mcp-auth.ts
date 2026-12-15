/**
 * ExtensionService MCP sign-in RPCs (List/Get/Create/Update/DeleteMcpAuthRequest).
 *
 * The handlers in `mcp-oauth/mcp-oauth-routes.ts` register into a private
 * route table (never on the HTTP router) and run in process, so their
 * validation, Teams native sign-in checks and auto-retry stay as they were.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    McpAuthRequestSchema, McpAuthStatus, type ExtensionService, type McpAuthRequest,
} from '@plusplusoneplusplus/coc-api';
import { createInProcessRoutes } from './in-process-routes';
import type { Route } from '../types';

export type McpAuthRpcs = Pick<ServiceImpl<typeof ExtensionService>,
    'listMcpAuthRequests' | 'getMcpAuthRequest' | 'createMcpAuthRequest' | 'updateMcpAuthRequest' | 'deleteMcpAuthRequest'>;

interface PendingRecord {
    id: string; serverName: string; serverUrl: string; authorizationUrl?: string;
    processId?: string; workspaceId?: string; status: string; createdAt: number; updatedAt: number; error?: string;
}

const STATUS: Record<string, McpAuthStatus> = {
    pending: McpAuthStatus.PENDING, completed: McpAuthStatus.COMPLETED, failed: McpAuthStatus.FAILED,
};
const STATUS_NAME: Partial<Record<McpAuthStatus, string>> = {
    [McpAuthStatus.PENDING]: 'pending', [McpAuthStatus.COMPLETED]: 'completed', [McpAuthStatus.FAILED]: 'failed',
};

export function toMcpAuthRequest(r: PendingRecord): McpAuthRequest {
    return create(McpAuthRequestSchema, {
        id: r.id, serverName: r.serverName, serverUrl: r.serverUrl, authorizationUrl: r.authorizationUrl ?? '',
        chatId: r.processId ?? '', repoId: r.workspaceId ?? '', status: STATUS[r.status] ?? McpAuthStatus.UNSPECIFIED,
        createdAt: BigInt(r.createdAt ?? 0), updatedAt: BigInt(r.updatedAt ?? 0), error: r.error ?? '',
    });
}

function query(entries: Record<string, string | undefined>): string {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(entries)) {if (v) {params.set(k, v);}}
    const text = params.toString();
    return text ? `?${text}` : '';
}

/**
 * MCP sign-in RPCs over the private route table `routes` (filled by
 * `registerMcpOauthRoutes`). Without it (MCP OAuth off) every call is
 * FailedPrecondition.
 */
export function createMcpAuthRpcs(routes: readonly Route[] | undefined): McpAuthRpcs {
    const table = routes ? createInProcessRoutes(routes) : undefined;
    const api = () => {
        if (!table) {throw new ConnectError('MCP sign-in is not available on this server', Code.FailedPrecondition);}
        return table;
    };
    const item = (id: string) => `/api/mcp-oauth/pending/${encodeURIComponent(id)}`;
    const owner = (req: { repoId: string; chatId: string }) => query({ workspaceId: req.repoId, processId: req.chatId });

    return {
        async listMcpAuthRequests(req) {
            const answer = await api().json<{ items: PendingRecord[] }>('GET', `/api/mcp-oauth/pending${query({
                status: STATUS_NAME[req.status], workspaceId: req.repoId, processId: req.chatId,
            })}`);
            return { requests: answer.items.map(toMcpAuthRequest) };
        },

        async getMcpAuthRequest(req) {
            return { request: toMcpAuthRequest(await api().json<PendingRecord>('GET', `${item(req.id)}${owner(req)}`)) };
        },

        async createMcpAuthRequest(req) {
            if (!req.serverName) {throw new ConnectError('server_name is required', Code.InvalidArgument);}
            const answer = await api().json<{ requestId?: string; authorizationUrl?: string; alreadyAuthenticated?: boolean }>(
                'POST', '/api/mcp-oauth/start', { serverName: req.serverName, workspaceId: req.repoId || undefined, force: req.force });
            if (answer.alreadyAuthenticated || !answer.requestId) {return { alreadyAuthenticated: true };}
            return {
                request: create(McpAuthRequestSchema, {
                    id: answer.requestId, serverName: req.serverName, authorizationUrl: answer.authorizationUrl ?? '',
                    repoId: req.repoId, status: McpAuthStatus.PENDING,
                }),
            };
        },

        async updateMcpAuthRequest(req) {
            if (req.retry) {
                const answer = await api().json<PendingRecord & { retryEnqueued?: boolean }>('POST', `${item(req.id)}/complete-and-retry${owner(req)}`);
                return { request: toMcpAuthRequest(answer), retryEnqueued: answer.retryEnqueued === true };
            }
            const status = STATUS_NAME[req.status];
            if (status !== 'completed' && status !== 'failed') {throw new ConnectError('status must be COMPLETED or FAILED', Code.InvalidArgument);}
            const answer = await api().json<PendingRecord>('POST', `${item(req.id)}/resolve`, { status, ...(req.error ? { error: req.error } : {}) });
            return { request: toMcpAuthRequest(answer) };
        },

        async deleteMcpAuthRequest(req) {
            await api().json('DELETE', `${item(req.id)}${owner(req)}`);
            return {};
        },
    };
}
